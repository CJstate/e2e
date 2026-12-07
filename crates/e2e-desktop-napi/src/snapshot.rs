//! One window's accessibility tree, read into the raw snapshot shape
//! `nodes.ts` projects: a node per element, a ref for every control, and the
//! tree cut where the depth limit, the node budget, or the deadline stops it.

use crate::ax::{self, Element, Value};
use crate::failure::{Failure, Outcome, codes};
use crate::refs::{self, Entry};
use crate::renderer::{self, Readiness};
use crate::roles;
use crate::windows::{self, Rect};
use serde::Serialize;
use std::time::Instant;

mod chrome;
use chrome::{system_title_bar_control, title_bar_band, window_chrome};

/// The most nodes one snapshot reads; a window with more is read in part (`truncated`).
const MAX_NODES: usize = 8_000;

/// The most children read under one node; the rest are left out, and the node says so. As many as a snapshot reads in
/// all, so a long list costs only what the node budget already bounds, and a window cut short is one too large to read.
pub(crate) const MAX_CHILDREN: usize = MAX_NODES;

/// The most levels a read goes down, wrappers of a page included: `max_depth` does not count those, and this bounds
/// the walk's recursion on a page nested past any reason.
const MAX_TREE_DEPTH: usize = 256;

/// Every attribute one request reads of a node.
const ATTRIBUTES: [&str; 20] = [
    "AXRole",
    "AXSubrole",
    "AXTitle",
    "AXDescription",
    "AXValue",
    "AXIdentifier",
    "AXEnabled",
    "AXFocused",
    "AXSelected",
    "AXExpanded",
    "AXPosition",
    "AXSize",
    "AXPlaceholderValue",
    "AXHelp",
    "AXTitleUIElement",
    "AXVerticalScrollBar",
    "AXHorizontalScrollBar",
    "AXHeadingLevel",
    "AXDisclosing",
    // A web page's element `id`, which Chromium reports.
    "AXDOMIdentifier",
];

#[derive(Serialize)]
pub struct NativeId {
    kind: &'static str,
    value: String,
}

/// One node of a snapshot, as `nodes.ts` reads it.
#[derive(Serialize)]
pub struct RawNode {
    #[serde(skip_serializing_if = "Option::is_none")]
    ref_id: Option<String>,
    role: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hint: Option<String>,
    /// A heading's level, 1-based, from `AXHeadingLevel` (macOS 26), else from the number a web view reports as the
    /// heading's value.
    #[serde(skip_serializing_if = "Option::is_none")]
    level: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    placeholder: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    native_id: Option<NativeId>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    states: Vec<&'static str>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    available_actions: Vec<&'static str>,
    /// The axes a node offered `Scroll` scrolls along: `vertical`, `horizontal`, or both.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    scroll_axes: Vec<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bounds: Option<Rect>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    subtree_truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    children_count: Option<usize>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    children: Vec<RawNode>,
}

#[derive(Serialize)]
pub struct WindowRef {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<String>,
}

/// A snapshot, as `snapshot` answers.
#[derive(Serialize)]
pub struct RawSnapshot {
    snapshot_id: String,
    /// False when the read missed part of the window: the deadline stopped it, or the app did not answer for an
    /// element that still exists. What it did not reach may be there.
    complete: bool,
    /// True when the deadline stopped the read: it is incomplete because the caller's time ran out, not because the
    /// app stalled or a limit cut it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    timed_out: bool,
    /// True when the app did not answer for the window itself: the tree is a bare window, which is no window read yet.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    root_unread: bool,
    /// True when the node budget stopped the read.
    truncated: bool,
    ref_count: usize,
    tree: RawNode,
    window: WindowRef,
}

/// What a snapshot is asked for.
pub struct Request {
    pub pid: i32,
    pub window: u32,
    pub max_depth: usize,
    /// Keep only controls and the nodes that hold them.
    pub interactive: bool,
    pub deadline: Instant,
}

struct Walk {
    pid: i32,
    window: u32,
    snapshot: String,
    max_depth: usize,
    interactive: bool,
    deadline: Instant,
    focused: Option<Element>,
    /// The app did not answer which element holds its focus in time: no node reads as focused, and the read is
    /// incomplete, never filled in from each element's own `AXFocused` (a table's cells report the table's focus).
    focus_unknown: bool,
    /// Until when a page with nothing in it, or a window with no page in it, is one Chromium is still building
    /// (`renderer`), a hole in the read.
    building_until: Option<Instant>,
    /// How many web pages the read met.
    pages: usize,
    /// The class of the view a window of a Chromium app holds its page in (`renderer::Prepared::page_host`).
    page_host: Option<&'static str>,
    /// Whether the read met that view.
    hosts_page: bool,
    /// The window's own title-bar buttons, as it names them (`AXCloseButton`, ...); `None` when it names none.
    chrome: Option<Vec<Element>>,
    /// The band of the screen, top to bottom, the window's title-bar buttons sit in; `None` when it names none.
    title_bar: Option<(f64, f64)>,
    /// What macOS draws over the window's title bar as windows of the app's own (`windows::drawn_over_title_bar`), read
    /// only when a menu button sits in the title-bar band: listing every window on screen is not free.
    drawn: Option<Vec<Rect>>,
    nodes: usize,
    complete: bool,
    /// Whether the deadline stopped the read.
    timed_out: bool,
    /// Whether the app did not answer for the window itself.
    root_unread: bool,
    /// How many reads of an element that still exists failed; a parent whose subtree lost one is truncated.
    lost: usize,
    truncated: bool,
    /// Whether `maxDepth` (or the recursion bound) left children of some node unread, where a page may be.
    depth_cut: bool,
    refs: Vec<(String, Entry)>,
    /// The text of every text node read so far, in reading order, pruned ones too: a row or cell with no name of its
    /// own takes it from the text inside it.
    content: Vec<String>,
}

/// Whether a failed read leaves a hole: the app did not answer in time (it stalled), so an element that is there was
/// not read. Any other error is the element's own answer (gone, no such value, a SwiftUI element that answers
/// `kAXErrorFailure`), which a read of it again would give too, so it is left out as before.
fn missed(error: ax::AXError) -> bool {
    error == ax::AX_CANNOT_COMPLETE
}

fn label(value: Option<String>) -> Option<String> {
    value.filter(|text| !text.trim().is_empty())
}

/// What a node's attributes say, read in one request.
struct Read {
    role: &'static str,
    ax_role: String,
    subrole: Option<String>,
    title: Option<String>,
    description: Option<String>,
    value: Option<Value>,
    identifier: Option<String>,
    enabled: Option<bool>,
    focused: Option<bool>,
    selected: Option<bool>,
    expanded: Option<bool>,
    disclosing: Option<bool>,
    bounds: Option<Rect>,
    placeholder: Option<String>,
    help: Option<String>,
    title_element: Option<Element>,
    /// A vertical scroll bar, listed as an attribute.
    vertical_bar: bool,
    /// A horizontal scroll bar, listed as an attribute.
    horizontal_bar: bool,
    heading_level: Option<u32>,
    /// A web page's element `id`.
    dom_identifier: Option<String>,
}

fn read(element: &Element) -> Result<Read, ax::AXError> {
    let mut values = element.attributes(&ATTRIBUTES)?;
    let mut take = |index: usize| values[index].take();
    let ax_role = take(0).and_then(|value| value.text().map(str::to_owned)).unwrap_or_default();
    let subrole = take(1).and_then(|value| value.text().map(str::to_owned));
    let title = label(take(2).and_then(|value| value.text().map(str::to_owned)));
    let description = label(take(3).and_then(|value| value.text().map(str::to_owned)));
    let value = take(4);
    let identifier = label(take(5).and_then(|value| value.text().map(str::to_owned)));
    let enabled = take(6).and_then(|value| value.boolean());
    let focused = take(7).and_then(|value| value.boolean());
    let selected = take(8).and_then(|value| value.boolean());
    let expanded = take(9).and_then(|value| value.boolean());
    let disclosing = take(18).and_then(|value| value.boolean());
    let bounds = match (take(10), take(11)) {
        (Some(Value::Point(x, y)), Some(Value::Size(width, height))) => Some(Rect { x, y, width, height }),
        _ => None,
    };
    let placeholder = label(take(12).and_then(|value| value.text().map(str::to_owned)));
    let help = label(take(13).and_then(|value| value.text().map(str::to_owned)));
    let title_element = take(14).and_then(|value| value.element().cloned());
    // Only an element is a scroll bar: macOS may answer an attribute the area does not support with null.
    let vertical_bar = matches!(take(15), Some(Value::Element(_)));
    let horizontal_bar = matches!(take(16), Some(Value::Element(_)));
    let heading_level = level_of(take(17));
    let dom_identifier = label(take(19).and_then(|value| value.text().map(str::to_owned)));
    let role = roles::role(&ax_role, subrole.as_deref());
    Ok(Read {
        role,
        ax_role,
        subrole,
        title,
        description,
        value,
        identifier,
        enabled,
        focused,
        selected,
        expanded,
        disclosing,
        bounds,
        placeholder,
        help,
        title_element,
        vertical_bar,
        horizontal_bar,
        heading_level,
        dom_identifier,
    })
}

/// A heading level an app answered: a whole number from 1 up. Anything else is no level.
fn level_of(value: Option<Value>) -> Option<u32> {
    match value {
        Some(Value::Number(number)) if number.fract() == 0.0 && (1.0..=f64::from(u32::MAX)).contains(&number) => Some(number as u32),
        _ => None,
    }
}

/// The value a node shows as text. A web view reports a heading's level as its value, a number, and the heading's text
/// as its title, so a heading's number is its level and never its text. A Chromium page (`web`) keeps a number input's
/// and a range's value as a 32-bit float: `0.7` reads as 0.699999988079071, and shows in that float's shortest form, `0.7`.
fn shown_value(role: &str, value: Option<&Value>, web: bool) -> Option<String> {
    match value {
        Some(Value::Number(_)) if role == "heading" => None,
        Some(Value::Number(number)) if web && number.fract() != 0.0 && *number == f64::from(*number as f32) => Some((*number as f32).to_string()),
        value => value.and_then(Value::display),
    }
}

/// The text of the element that labels another (`AXTitleUIElement`).
/// `Err` for a read the app did not answer in time: a name it may have had.
pub(crate) fn label_of(element: &Element) -> Result<Option<String>, ax::AXError> {
    let values = match element.attributes(&["AXValue", "AXTitle"]) {
        Ok(values) => values,
        Err(ax::AX_CANNOT_COMPLETE) => return Err(ax::AX_CANNOT_COMPLETE),
        Err(_) => return Ok(None),
    };
    Ok(values.into_iter().flatten().find_map(|value| label(value.text().map(str::to_owned))))
}

/// The part of the screen a node's children can show in, from the node's own `clip`. What a scroll area shows is its
/// own frame: its children outside it are scrolled out of view. An open menu and a popover float above the window, so
/// their items are not cut by the window's frame.
fn inner_clip(role: &str, bounds: Option<Rect>, clip: Option<Rect>) -> Option<Rect> {
    match (role, bounds) {
        ("scrollarea", Some(bounds)) => clip.map(|clip| intersect(clip, bounds)).or(Some(bounds)),
        _ if floats(role) => None,
        _ => clip,
    }
}

/// Roles that float above their window: an open menu and a popover.
fn floats(role: &str) -> bool {
    matches!(role, "menu" | "popover")
}

/// Whether a node shows as expanded. A disclosure triangle shows its state as its value, and an outline row says
/// whether its children show as `AXDisclosing`; neither has `AXExpanded`, which wins when an element has both.
fn expanded(role: &str, expanded: Option<bool>, disclosing: Option<bool>, toggle: Option<u8>) -> bool {
    expanded.or(disclosing) == Some(true) || (role == "disclosure" && toggle == Some(1))
}

/// Whether a node shows as selected. A menu reports its highlighted item as selected: that is where the pointer is, not
/// a choice.
fn selected(role: &str, selected: Option<bool>, toggle: Option<u8>) -> bool {
    // An AppKit tab (an AXRadioButton with the AXTabButton subrole) says it is the active one by its value, as a radio
    // button says it is checked.
    (selected == Some(true) && role != "menuitem") || (role == "tab" && toggle == Some(1))
}

/// The state a box's value shows: off, on, or mixed, from a number, a boolean, or the words toolkits use.
pub(crate) fn parse_toggle(value: Option<&Value>) -> Option<u8> {
    match value? {
        Value::Number(number) => Some(*number as u8),
        Value::Bool(value) => Some(*value as u8),
        Value::Text(text) => match text.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "on" | "checked" => Some(1),
            "0" | "false" | "off" | "unchecked" => Some(0),
            "2" | "mixed" | "indeterminate" => Some(2),
            _ => None,
        },
        _ => None,
    }
}

/// The overlap of two rectangles, empty when they do not meet.
fn intersect(a: Rect, b: Rect) -> Rect {
    let x = a.x.max(b.x);
    let y = a.y.max(b.y);
    let right = (a.x + a.width).min(b.x + b.width);
    let bottom = (a.y + a.height).min(b.y + b.height);
    Rect { x, y, width: (right - x).max(0.0), height: (bottom - y).max(0.0) }
}

/// The most ancestors `placement` walks up from an element to its window.
const MAX_ANCESTORS: usize = 256;

/// Where an element is, as far as showing it goes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Placement {
    /// In its window and every scroll area it is in.
    Shown,
    /// Outside a scroll area it is in, or its window: a scroll into view can bring it back.
    ScrolledOut,
    /// In a minimized window: no scroll shows it.
    Minimized,
    /// A control with no width or height and nothing inside it: it draws nothing, wherever it is.
    Collapsed,
}

/// Where an element is now, by the test the snapshot reads `offscreen` with: its frame against the window and every
/// scroll area it is in, up to a menu or popover, which floats above the window. A minimized window shows nothing,
/// whatever its frames say. An element with no frame has no place to judge, and shows. `Err` when the app did not
/// answer in time, or with `AX_INVALID_ELEMENT` when the element or an ancestor is gone: a gone element shows nowhere.
pub(crate) fn placement(element: &Element) -> Result<Placement, ax::AXError> {
    // Every frame is read so that a stall fails the placement: a frame the app did not answer is no proof it shows.
    let frame = element.read_frame()?;
    if let Some((_, _, width, height)) = frame
        && (width <= 0.0 || height <= 0.0)
    {
        // A count the app did not answer in time is no proof the control holds nothing.
        let empty = match element.count("AXChildren") {
            Ok(count) => count == 0,
            Err(error @ (ax::AX_CANNOT_COMPLETE | ax::AX_INVALID_ELEMENT)) => return Err(error),
            Err(_) => true,
        };
        if empty {
            return Ok(Placement::Collapsed);
        }
    }
    let mut clip: Option<Rect> = None;
    // A parent the app did not answer in time may be a scroll area that hides the element: a stall fails, never ends
    // the walk as if the window were reached.
    let parent_of = |element: &Element| match element.attribute("AXParent") {
        Ok(Value::Element(parent)) => Ok(Some(parent)),
        Err(error @ (ax::AX_CANNOT_COMPLETE | ax::AX_INVALID_ELEMENT)) => Err(error),
        _ => Ok(None),
    };
    let mut next = parent_of(element)?;
    for _ in 0..MAX_ANCESTORS {
        let Some(parent) = next else { break };
        let role = match parent.attribute("AXRole") {
            Ok(value) => value.text().unwrap_or_default().to_owned(),
            Err(error @ (ax::AX_CANNOT_COMPLETE | ax::AX_INVALID_ELEMENT)) => return Err(error),
            Err(_) => String::new(),
        };
        if floats(roles::role(&role, None)) {
            break;
        }
        if role == "AXWindow" {
            match parent.attribute("AXMinimized") {
                Ok(Value::Bool(true)) => return Ok(Placement::Minimized),
                Err(ax::AX_CANNOT_COMPLETE) => return Err(ax::AX_CANNOT_COMPLETE),
                _ => {}
            }
        }
        if matches!(role.as_str(), "AXScrollArea" | "AXWindow")
            && let Some((x, y, width, height)) = parent.read_frame()?
        {
            let frame = Rect { x, y, width, height };
            clip = Some(clip.map_or(frame, |clip| intersect(clip, frame)));
        }
        if role == "AXWindow" {
            break;
        }
        next = parent_of(&parent)?;
    }
    let outside_clip = match (frame, clip) {
        (Some((x, y, width, height)), Some(clip)) => outside(Rect { x, y, width, height }, clip),
        _ => false,
    };
    Ok(if outside_clip { Placement::ScrolledOut } else { Placement::Shown })
}

/// Whether `inner` lies wholly outside `outer`.
fn outside(inner: Rect, outer: Rect) -> bool {
    // A node with no size has no place to judge: an open menu reports a zero frame while its items have real ones.
    if inner.width <= 0.0 || inner.height <= 0.0 {
        return false;
    }
    outer.width <= 0.0
        || outer.height <= 0.0
        || inner.x + inner.width <= outer.x
        || inner.x >= outer.x + outer.width
        || inner.y + inner.height <= outer.y
        || inner.y >= outer.y + outer.height
}

fn push(actions: &mut Vec<&'static str>, action: &'static str) {
    if !actions.contains(&action) {
        actions.push(action);
    }
}

impl Walk {
    /// What macOS draws over the title bar, read the first time it is asked for in this snapshot.
    fn drawn_rects(&mut self) -> Vec<Rect> {
        self.drawn.get_or_insert_with(|| windows::drawn_over_title_bar(self.pid, self.window)).clone()
    }

    fn expired(&self) -> bool {
        Instant::now() >= self.deadline
    }

    /// Notes a read of an element that still exists and did not answer: the snapshot is no longer complete.
    fn lose(&mut self) {
        self.complete = false;
        self.lost += 1;
    }

    /// Whether an attribute can be set. A stall leaves a hole in the read: a field the app did not answer about is not
    /// read-only.
    fn settable(&mut self, element: &Element, name: &str) -> bool {
        element.settable(name).unwrap_or_else(|error| {
            if missed(error) {
                self.lose();
            }
            false
        })
    }

    /// The actions a control takes, in the raw vocabulary, and the axes it scrolls along when it takes `Scroll`. `web`
    /// says the node is in a web page.
    fn actions(&mut self, element: &Element, read: &Read, web: bool) -> (Vec<&'static str>, Vec<&'static str>) {
        let mut out = Vec::new();
        let role = read.role;
        let names = if roles::inert(role) {
            Vec::new()
        } else {
            element.actions().unwrap_or_else(|error| {
                if missed(error) {
                    self.lose();
                }
                Vec::new()
            })
        };
        let has = |name: &str| names.iter().any(|candidate| candidate == name);
        // Chromium offers AXShowMenu and AXScrollToVisible on every element of a page, and AXPress on every element inside
        // one with a click handler, which passes the click on: an unnamed generic element (a `<div>`) that offers them is
        // a wrapper of controls, not one.
        let wrapper = web && role == "group" && unnamed(read);
        if (has("AXPress") && !wrapper)
            || has("AXOpen")
            || has("AXConfirm")
            || (matches!(role, "row" | "cell" | "treeitem" | "option" | "tab") && self.settable(element, "AXSelected"))
        {
            push(&mut out, "Click");
            if roles::toggleable(role) {
                push(&mut out, "Toggle");
            }
        }
        if has("AXShowMenu") && !wrapper && !matches!(role, "window" | "sheet" | "dialog" | "application") {
            push(&mut out, "RightClick");
        }
        if has("AXScrollToVisible") && !wrapper {
            push(&mut out, "ScrollTo");
        }
        // SwiftUI gives every scroll area the page actions, also one whose content fits: only a scroll bar says a scroll
        // area scrolls. A viewport swipe goes to the first node offered Scroll, so one that cannot scroll must not be.
        let (vertical, horizontal) = if role == "scrollarea" {
            (
                read.vertical_bar || crate::actions::scroll_bar(element, true).is_some(),
                read.horizontal_bar || crate::actions::scroll_bar(element, false).is_some(),
            )
        } else {
            (has("AXScrollDownByPage") || has("AXScrollUpByPage"), has("AXScrollLeftByPage") || has("AXScrollRightByPage"))
        };
        // A viewport swipe goes to the first node that scrolls along its axis: a carousel does not take a swipe down.
        let mut axes = Vec::new();
        if vertical {
            axes.push("vertical");
        }
        if horizontal {
            axes.push("horizontal");
        }
        if !axes.is_empty() {
            push(&mut out, "Scroll");
        }
        // A pop-up button's value is one of its options, never free text: Chromium lists a `<select>`'s as settable.
        let value_settable = roles::bears_value(role) && read.ax_role != "AXPopUpButton" && self.settable(element, "AXValue");
        // A stepper steps toward a number only when it shows one.
        let steps = (has("AXIncrement") || has("AXDecrement")) && matches!(read.value, Some(Value::Number(_)));
        if steps || value_settable {
            push(&mut out, "SetValue");
        }
        if (role == "combobox" && (value_settable || read.ax_role == "AXPopUpButton")) || roles::collection(role) {
            push(&mut out, "Select");
        }
        if (roles::interactive(role) || roles::collection(role)) && self.settable(element, "AXFocused") {
            push(&mut out, "SetFocus");
        }
        // An AppKit password field takes keystrokes but restricts AXSelectedText: a value it lets be set says it takes text.
        let secure = read.subrole.as_deref() == Some("AXSecureTextField") || read.ax_role == "AXSecureTextField";
        if roles::takes_text(role) && ((secure && value_settable) || self.settable(element, "AXSelectedText")) {
            push(&mut out, "TypeText");
        }
        if (roles::expandable(role) && self.settable(element, "AXExpanded")) || (has("AXPress") && roles::expandable(role)) {
            push(&mut out, "Expand");
            push(&mut out, "Collapse");
        }
        (out, axes)
    }

    /// The children of an element, at most `MAX_CHILDREN`, and how many it has.
    fn children(&mut self, element: &Element, role: &str) -> (Vec<Element>, usize) {
        if roles::large(role) {
            let count = match element.count("AXChildren") {
                Ok(count) => count,
                Err(error) => {
                    if missed(error) {
                        self.lose();
                    }
                    0
                }
            };
            let children = if count == 0 {
                Vec::new()
            } else {
                element.elements("AXChildren", MAX_CHILDREN).unwrap_or_else(|error| {
                    if missed(error) {
                        self.lose();
                    }
                    Vec::new()
                })
            };
            return (children, count);
        }
        let children = match element.attribute("AXChildren") {
            Ok(Value::Array(items)) => {
                items.into_iter().filter_map(|item| if let Value::Element(element) = item { Some(element) } else { None }).collect::<Vec<_>>()
            }
            Err(error) if missed(error) => {
                self.lose();
                Vec::new()
            }
            _ => Vec::new(),
        };
        let count = children.len();
        (children.into_iter().take(MAX_CHILDREN).collect(), count)
    }

    /// Reads one node and the levels under it. `None` for a node an interactive read leaves out, or one that is gone.
    /// `clip` is the part of the screen the node can show in: the window, cut by every scroll area above it. `level`
    /// counts the levels `max_depth` limits, `at.depth` every level, and `at.web` says the node is in a web page.
    fn node(&mut self, element: &Element, level: usize, at: At, root: bool, clip: Option<Rect>) -> Option<RawNode> {
        if self.nodes >= MAX_NODES {
            self.truncated = true;
            return None;
        }
        self.nodes += 1;
        let read = match read(element) {
            Ok(read) => read,
            // Still there, but the app did not answer: the read has a hole.
            Err(error) if !root && missed(error) => {
                self.lose();
                return None;
            }
            // Gone since its parent listed it, or an element that refuses reads: nothing a later read would find.
            Err(_) if !root => return None,
            // The window closed after it was found: no tree, rather than an empty one that reads as complete.
            Err(ax::AX_INVALID_ELEMENT) => return None,
            Err(error) => {
                if missed(error) {
                    self.lose();
                    self.root_unread = true;
                }
                Read {
                    role: "window",
                    ax_role: "AXWindow".into(),
                    subrole: None,
                    title: None,
                    description: None,
                    value: None,
                    identifier: None,
                    enabled: None,
                    focused: None,
                    selected: None,
                    expanded: None,
                    disclosing: None,
                    bounds: None,
                    placeholder: None,
                    help: None,
                    title_element: None,
                    vertical_bar: false,
                    horizontal_bar: false,
                    heading_level: None,
                    dom_identifier: None,
                }
            }
        };
        // The window's own title-bar buttons are window chrome, never the app's controls: the window names them
        // (`chrome`), so a button of the app's content with the same subrole (a tab's close button) stays. A window that
        // names none falls back to the subrole.
        let chrome = match &self.chrome {
            Some(chrome) => chrome.contains(element),
            None => roles::window_control_name(read.subrole.as_deref()).is_some(),
        } || system_title_bar_control(at.depth == 2, &read.ax_role, read.bounds, self.title_bar, || self.drawn_rects());
        if !root && chrome {
            return None;
        }
        let role = if root && read.role == "unknown" { "window" } else { read.role };
        let secure = read.subrole.as_deref() == Some("AXSecureTextField") || read.ax_role == "AXSecureTextField";
        let (actions, scroll_axes) = self.actions(element, &read, at.web);

        // The name a control takes from its label element: a stall reading it leaves the name unknown, a hole in the read,
        // so a locator cannot take the control's absence by that name as proof.
        let labelled = match read.title_element.as_ref().map(label_of) {
            Some(Ok(text)) => text,
            Some(Err(_)) => {
                self.lose();
                None
            }
            None => None,
        };
        let text_value = if secure { None } else { shown_value(role, read.value.as_ref(), at.web) };
        let name = read
            .title
            .clone()
            .or(labelled)
            .or_else(|| read.description.clone())
            .or_else(|| if roles::text(role) { label(text_value.clone()) } else { None })
            // An option of a web page's `<select>`, which Chromium leaves untitled with its text as its value.
            .or_else(|| if role == "menuitem" { label(text_value.clone()) } else { None })
            .or_else(|| if roles::takes_text(role) { read.placeholder.clone() } else { None });
        let description = read.description.clone().filter(|description| Some(description) != name.as_ref());

        let mut states = Vec::new();
        // The app's focused element is the one source: a table's cells report the table's focus as their own.
        let focused = match &self.focused {
            Some(focused) => focused == element,
            None if self.focus_unknown => false,
            None => read.focused == Some(true),
        };
        if focused {
            states.push("focused");
        }
        if read.enabled == Some(false) {
            states.push("disabled");
        }
        if secure {
            states.push("secure");
        }
        let toggle = parse_toggle(read.value.as_ref());
        if expanded(role, read.expanded, read.disclosing, toggle) {
            states.push("expanded");
        }
        if roles::toggleable(role) {
            match toggle {
                Some(1) => states.push("checked"),
                Some(2) => states.push("indeterminate"),
                _ => {}
            }
        }
        if selected(role, read.selected, toggle) {
            states.push("selected");
        }
        if role == "button" && toggle == Some(1) && read.subrole.as_deref() == Some("AXToggleButton") {
            states.push("pressed");
        }
        if matches!(role, "textfield" | "combobox") && !actions.contains(&"SetValue") {
            states.push("readonly");
        }
        // A menu or a popover floats above the window, so the window's frame does not hide it.
        if let (false, Some(bounds), Some(clip)) = (root || floats(role), read.bounds, clip)
            && outside(bounds, clip)
        {
            states.push("offscreen");
        }

        // A table's row gets a ref whatever it offers: an NSTableView selects it through the table's AXSelectedRows,
        // which a tap uses, not an action of the row. So does an element whose one action scrolls it into view.
        let ref_id = if !root
            && (roles::interactive(role)
                || role == "row"
                || actions
                    .iter()
                    .any(|action| matches!(*action, "Click" | "SetValue" | "Select" | "Scroll" | "RightClick" | "TypeText" | "Expand" | "ScrollTo")))
        {
            let reference = format!("@{}:e{}", self.snapshot, self.refs.len() + 1);
            self.refs.push((reference.clone(), Entry { element: element.clone(), pid: self.pid, window: self.window, web_content: at.web }));
            Some(reference)
        } else {
            None
        };

        let mut node = RawNode {
            ref_id,
            role,
            name,
            value: text_value,
            description,
            hint: read.help.clone(),
            level: if role == "heading" { read.heading_level.or_else(|| level_of(read.value.clone())) } else { None },
            placeholder: read.placeholder.clone(),
            native_id: native_id(read.identifier.clone(), read.dom_identifier.clone(), at.web),
            states,
            available_actions: actions,
            scroll_axes,
            bounds: read.bounds,
            subtree_truncated: false,
            children_count: None,
            children: Vec::new(),
        };

        let inner = inner_clip(role, read.bounds, clip);
        let content_from = self.content.len();
        let child_level = level_below(level, at.web && wrapper(&node));
        // Only a Chromium app's pages: WebKit's (Safari, a web view) read as before.
        let child_at = At { depth: at.depth + 1, web: at.web || (role == "webarea" && self.page_host.is_some()) };
        if role == "webarea" {
            self.pages += 1;
        }
        // Only the few views of the window's own frame are asked: a page's elements list their CSS classes there.
        if !at.web
            && !self.hosts_page
            && role == "group"
            && let Some(host) = self.page_host
        {
            match holds_class(element, host) {
                Ok(hosts) => self.hosts_page = hosts,
                Err(_) => self.lose(),
            }
        }
        if role == "scrollbar" {
            // A scroll bar's arrows and page areas are its parts, not controls of their own.
        } else if past_reach(child_level, child_at.depth, self.max_depth) {
            let count = match element.count("AXChildren") {
                Ok(count) => count,
                Err(error) => {
                    // A stalled count could hide children past the depth limit: the read has a hole.
                    if missed(error) {
                        self.lose();
                        node.subtree_truncated = true;
                    }
                    0
                }
            };
            if count > 0 {
                node.children_count = Some(count);
                self.depth_cut = true;
            }
            if at.web && unconnected_frame(&read.ax_role, read.subrole.as_deref(), count) {
                node.states.push("unread");
            }
        } else if self.expired() {
            self.complete = false;
            self.timed_out = true;
            node.subtree_truncated = element.count("AXChildren").unwrap_or(0) > 0;
        } else {
            let lost = self.lost;
            let (children, count) = self.children(element, role);
            if count > children.len() {
                node.subtree_truncated = true;
            }
            for child in &children {
                if self.expired() {
                    self.complete = false;
                    self.timed_out = true;
                    node.subtree_truncated = true;
                    break;
                }
                if self.nodes >= MAX_NODES {
                    self.truncated = true;
                    node.subtree_truncated = true;
                    break;
                }
                if let Some(child) = self.node(child, child_level, child_at, false, inner) {
                    node.children.push(child);
                }
            }
            if self.lost > lost {
                node.subtree_truncated = true;
            }
            if at.web && unconnected_frame(&read.ax_role, read.subrole.as_deref(), count) {
                node.states.push("unread");
            }
            // Chromium builds a page's tree a moment after it was switched on: a page with nothing in it yet is not one
            // with nothing on it.
            if role == "webarea" && node.children.is_empty() && building(self.building_until, Instant::now()) {
                self.lose();
                node.subtree_truncated = true;
            }
        }
        if node.name.is_none() && roles::named_by_content(role) {
            node.name = content_name(&self.content[content_from..]);
        }
        if roles::text(role)
            && let Some(name) = &node.name
        {
            self.content.push(name.clone());
        }

        if self.interactive
            && !root
            && node.ref_id.is_none()
            && node.children.is_empty()
            && !node.subtree_truncated
            && node.children_count.is_none()
            && !node.states.contains(&"secure")
        {
            return None;
        }
        Some(node)
    }
}

/// Whether a node of a web page may be a frame whose page Chromium has not connected yet, as while the frame's renderer is
/// busy: a group with no children and no subrole, where an empty element is an `AXEmptyGroup`. What it shows is in no
/// read, so a screenshot paints it over. A focusable empty element reads the same, and is painted over too.
fn unconnected_frame(ax_role: &str, subrole: Option<&str>, children: usize) -> bool {
    ax_role == "AXGroup" && subrole.is_none() && children == 0
}

/// The level a node's children are read at. A page nests its controls in unnamed wrappers (a `<div>` with no role) far
/// deeper than a native window does: a wrapper's children are at its own level, so a dense web app reads as deep as the
/// controls in it.
fn level_below(level: usize, web_wrapper: bool) -> usize {
    if web_wrapper { level } else { level + 1 }
}

/// Whether a node at `level` (the levels that count toward `max_depth`) and `depth` (every level) is past what a read
/// walks: `MAX_TREE_DEPTH` bounds the recursion, wrappers included.
fn past_reach(level: usize, depth: usize, max_depth: usize) -> bool {
    level > max_depth || depth > MAX_TREE_DEPTH
}

/// Where a node sits: how many levels down, and whether in a web page.
#[derive(Clone, Copy)]
struct At {
    depth: usize,
    web: bool,
}

/// Whether a node of a web page is a wrapper nothing reads: a group with no name, value, description, id, or ref.
/// Chromium gives a `<div>` an empty value.
fn wrapper(node: &RawNode) -> bool {
    node.role == "group"
        && node.ref_id.is_none()
        && node.name.is_none()
        && node.value.as_deref().is_none_or(|value| value.trim().is_empty())
        && node.description.is_none()
        && node.native_id.is_none()
}

/// Whether a node has nothing to name it by: no title, label, description, or id.
fn unnamed(read: &Read) -> bool {
    read.title.is_none() && read.title_element.is_none() && read.description.is_none() && read.identifier.is_none() && read.dom_identifier.is_none()
}

/// A node's developer id: its `AXIdentifier`, else, in a web page (`web`), its element `id`. A browser's own toolbar
/// answers element ids too (`reload`), which would make a page's control of that id ambiguous.
fn native_id(identifier: Option<String>, dom_identifier: Option<String>, web: bool) -> Option<NativeId> {
    identifier.map(|value| NativeId { kind: "ax_identifier", value }).or_else(|| dom_identifier.filter(|_| web).map(|value| NativeId { kind: "dom_id", value }))
}

/// The name a row or cell takes from the text inside it, as an accessible name comes from content: every text, in
/// reading order, joined by spaces.
pub(crate) fn content_name(texts: &[String]) -> Option<String> {
    label(Some(texts.iter().map(|text| text.trim()).filter(|text| !text.is_empty()).collect::<Vec<_>>().join(" ")))
}

/// Whether a Chromium view is of a class (`AXDOMClassList`, which lists a view's class as a page's element lists its CSS
/// classes).
/// A read the app did not answer in time is no proof the class is missing.
fn holds_class(element: &Element, class: &str) -> Result<bool, ax::AXError> {
    match element.attribute("AXDOMClassList") {
        Ok(Value::Array(classes)) => Ok(classes.iter().any(|item| item.text() == Some(class))),
        Err(error) if missed(error) => Err(error),
        _ => Ok(false),
    }
}

/// Whether a window read with no page in it is still waiting for one: it holds the view a page goes in, or Chromium may
/// still be building the page's tree at `now`.
fn page_missing(pages: usize, hosts_page: bool, building_until: Option<Instant>, now: Instant) -> bool {
    pages == 0 && (hosts_page || building(building_until, now))
}

/// Whether Chromium may still be building a page's tree at `now`, from `renderer::Prepared::building_until`.
fn building(building_until: Option<Instant>, now: Instant) -> bool {
    building_until.is_some_and(|until| now < until)
}

/// What a read does about the pages of a Chromium app (`renderer`): the instant it waits for before it reads, and whether
/// the pages are missing from the read, and missing because they read whole only past the read's deadline.
fn pages_wait(readiness: Readiness, deadline: Instant) -> (Option<Instant>, bool, bool) {
    match readiness {
        Readiness::Ready => (None, false, false),
        Readiness::Settling { until } if until <= deadline => (Some(until), false, false),
        Readiness::Settling { .. } => (None, true, true),
        Readiness::Unreadable => (None, true, false),
    }
}

/// Reads one window of a process.
pub fn snapshot(request: Request) -> Outcome<RawSnapshot> {
    let window = windows::find(request.pid, request.window)?;
    // The pages of a Chromium app read only once switched on, and in part for a moment after.
    let web = renderer::prepare(request.pid);
    let (settled, pages_missing, pages_late) = pages_wait(web.readiness, request.deadline);
    if let Some(settled) = settled {
        std::thread::sleep(settled.saturating_duration_since(Instant::now()));
    }
    let app = Element::application(request.pid);
    let (focused, focus_unknown) = match app.attribute("AXFocusedUIElement") {
        Ok(Value::Element(focused)) => (Some(focused), false),
        Err(ax::AX_CANNOT_COMPLETE) => (None, true),
        _ => (None, false),
    };
    let window_bounds = window.frame().map(|(x, y, width, height)| Rect { x, y, width, height });
    let title = window.text("AXTitle");
    let chrome = window_chrome(&window);
    let mut walk = Walk {
        pid: request.pid,
        window: request.window,
        snapshot: refs::snapshot_id(),
        max_depth: request.max_depth.max(1),
        interactive: request.interactive,
        deadline: request.deadline,
        focused,
        focus_unknown,
        building_until: web.building_until,
        pages: 0,
        page_host: web.page_host,
        hosts_page: false,
        title_bar: chrome.as_deref().and_then(title_bar_band),
        chrome,
        drawn: None,
        nodes: 0,
        complete: !focus_unknown && !pages_missing,
        timed_out: pages_late,
        root_unread: false,
        lost: 0,
        depth_cut: false,
        truncated: false,
        refs: Vec::new(),
        content: Vec::new(),
    };
    // The window must answer: one that does not is gone, or its app is.
    match window.attribute("AXRole") {
        Ok(_) => {}
        Err(ax::AX_INVALID_ELEMENT) => return Err(Failure::refused(codes::WINDOW_NOT_FOUND, format!("window {} closed", request.window))),
        Err(ax::AX_CANNOT_COMPLETE) => {
            return Err(Failure::refused(codes::APP_UNRESPONSIVE, "the app did not answer in time").with_details(serde_json::json!({ "retryable": true })));
        }
        Err(ax::AX_API_DISABLED) => return Err(Failure::refused(codes::PERM_DENIED, "this process has no Accessibility permission")),
        Err(_) => {}
    }
    let tree = walk
        .node(&window, 1, At { depth: 1, web: false }, true, window_bounds)
        .ok_or_else(|| Failure::refused(codes::WINDOW_NOT_FOUND, format!("window {} could not be read", request.window)));
    // A busy renderer publishes its page late, seconds late while a script holds it, and until then the window holds no
    // page at all. A read cut at its depth limit may have left the page below the cut: it reads as cut there, not as one
    // whose page is missing.
    if !walk.depth_cut && page_missing(walk.pages, walk.hosts_page, walk.building_until, Instant::now()) {
        walk.lose();
    }
    // Accessibility permission taken away during the walk answers every read with an error the walk takes for an
    // element's own answer, and leaves it out: the tree would read as complete, and empty where it was not read.
    if !ax::trusted() {
        return Err(Failure::refused(codes::PERM_DENIED, "this process lost its Accessibility permission while it read the window"));
    }
    let tree = tree?;
    let ref_count = walk.refs.len();
    refs::insert_all(std::mem::take(&mut walk.refs));
    Ok(RawSnapshot {
        snapshot_id: walk.snapshot,
        complete: walk.complete,
        timed_out: walk.timed_out,
        root_unread: walk.root_unread,
        truncated: walk.truncated,
        ref_count,
        tree,
        window: WindowRef { id: request.window.to_string(), title },
    })
}

#[cfg(test)]
mod tests {
    use super::{
        MAX_TREE_DEPTH, RawNode, building, content_name, expanded, inner_clip, level_below, level_of, missed, native_id, outside, page_missing, pages_wait,
        past_reach, selected, shown_value, unconnected_frame, wrapper,
    };
    use crate::ax;
    use crate::renderer::Readiness;
    use crate::windows::Rect;
    use std::time::{Duration, Instant};

    #[test]
    fn names_a_row_from_the_text_inside_it() {
        let texts = |items: &[&str]| items.iter().map(|text| (*text).to_owned()).collect::<Vec<_>>();
        assert_eq!(content_name(&texts(&["Item 1"])).as_deref(), Some("Item 1"));
        assert_eq!(content_name(&texts(&["Invoice 42", " ", "Paid "])).as_deref(), Some("Invoice 42 Paid"));
        assert_eq!(content_name(&texts(&[])), None);
        assert_eq!(content_name(&texts(&["  "])), None);
    }

    const WINDOW: Rect = Rect { x: 0.0, y: 0.0, width: 800.0, height: 600.0 };

    #[test]
    fn reads_a_heading_level_only_from_a_whole_number_from_one() {
        assert_eq!(level_of(Some(ax::Value::Number(2.0))), Some(2));
        for value in [Some(ax::Value::Number(0.0)), Some(ax::Value::Number(1.5)), Some(ax::Value::Number(-1.0)), Some(ax::Value::Bool(true)), None] {
            assert_eq!(level_of(value), None);
        }
    }

    #[test]
    fn reads_a_headings_number_as_its_level_and_not_its_text() {
        let level = ax::Value::Number(2.0);
        assert_eq!(shown_value("heading", Some(&level), false), None);
        assert_eq!(level_of(Some(level.clone())), Some(2));
        assert_eq!(shown_value("heading", Some(&ax::Value::Text("Settings".into())), false).as_deref(), Some("Settings"));
        assert_eq!(shown_value("statictext", Some(&level), false).as_deref(), Some("2"));
        assert_eq!(shown_value("slider", Some(&level), false).as_deref(), Some("2"));
        // A Chromium page's 32-bit value shows as the page holds it; a native one as it reads, and a whole one as before.
        let tint = ax::Value::Number(f64::from(0.7_f32));
        assert_eq!(shown_value("slider", Some(&tint), true).as_deref(), Some("0.7"));
        assert_eq!(shown_value("slider", Some(&tint), false).as_deref(), Some("0.699999988079071"));
        assert_eq!(shown_value("slider", Some(&level), true).as_deref(), Some("2"));
        assert_eq!(shown_value("incrementor", Some(&ax::Value::Number(0.3)), true).as_deref(), Some("0.3"));
        assert_eq!(shown_value("heading", None, false), None);
    }

    #[test]
    fn reads_a_node_past_the_clip_as_outside() {
        assert!(outside(Rect { x: 0.0, y: 700.0, width: 100.0, height: 20.0 }, WINDOW));
        assert!(!outside(Rect { x: 10.0, y: 10.0, width: 100.0, height: 20.0 }, WINDOW));
    }

    #[test]
    fn counts_only_a_stall_as_a_hole_in_the_read() {
        assert!(missed(ax::AX_CANNOT_COMPLETE));
        for error in [ax::AX_INVALID_ELEMENT, ax::AX_NO_VALUE, ax::AX_ATTRIBUTE_UNSUPPORTED, ax::AX_FAILURE, ax::AX_NOT_IMPLEMENTED] {
            assert!(!missed(error), "{error}");
        }
    }

    #[test]
    fn reads_a_disclosure_triangle_by_its_value_and_no_menu_item_as_selected() {
        assert!(expanded("disclosure", None, None, Some(1)));
        assert!(!expanded("disclosure", None, None, Some(0)));
        assert!(!expanded("checkbox", None, None, Some(1)));
        assert!(expanded("treeitem", Some(true), None, None));
        // An outline row has no AXExpanded and says it shows its children as AXDisclosing.
        assert!(expanded("treeitem", None, Some(true), None));
        assert!(!expanded("treeitem", None, Some(false), None));
        assert!(!expanded("treeitem", Some(false), Some(true), None));
        assert!(!selected("menuitem", Some(true), None));
        assert!(selected("row", Some(true), None));
        // An AppKit tab is the active one by its value, and no other role is selected by it.
        assert!(selected("tab", None, Some(1)));
        assert!(!selected("tab", None, Some(0)));
        assert!(!selected("radiobutton", None, Some(1)));
    }

    #[test]
    fn leaves_a_popover_or_menu_past_the_window_unclipped() {
        // A SwiftUI popover hangs off its window: its text sits above the window's top edge.
        let above = Rect { x: 10.0, y: -37.0, width: 100.0, height: 20.0 };
        assert!(outside(above, inner_clip("group", None, Some(WINDOW)).expect("the window's clip")));
        assert_eq!(inner_clip("popover", None, Some(WINDOW)), None);
        assert_eq!(inner_clip("menu", None, Some(WINDOW)), None);
    }

    #[test]
    fn reads_a_box_state_from_a_number_a_boolean_or_a_word() {
        use super::parse_toggle;
        use crate::ax::Value;
        assert_eq!(parse_toggle(Some(&Value::Text("on".into()))), Some(1));
        assert_eq!(parse_toggle(Some(&Value::Text("off".into()))), Some(0));
        assert_eq!(parse_toggle(Some(&Value::Text("mixed".into()))), Some(2));
        assert_eq!(parse_toggle(Some(&Value::Number(1.0))), Some(1));
        assert_eq!(parse_toggle(Some(&Value::Bool(false))), Some(0));
        assert_eq!(parse_toggle(Some(&Value::Text("maybe".into()))), None);
    }

    fn group() -> RawNode {
        RawNode {
            ref_id: None,
            role: "group",
            name: None,
            value: None,
            description: None,
            hint: None,
            level: None,
            placeholder: None,
            native_id: None,
            states: Vec::new(),
            available_actions: Vec::new(),
            scroll_axes: Vec::new(),
            bounds: None,
            subtree_truncated: false,
            children_count: None,
            children: Vec::new(),
        }
    }

    #[test]
    fn reads_only_an_unnamed_group_with_no_ref_as_a_wrapper() {
        assert!(wrapper(&group()));
        // Chromium gives a `<div>` an empty value.
        assert!(wrapper(&RawNode { value: Some(" ".into()), ..group() }));
        assert!(!wrapper(&RawNode { name: Some("Sidebar".into()), ..group() }));
        assert!(!wrapper(&RawNode { ref_id: Some("@s:e1".into()), ..group() }));
        assert!(!wrapper(&RawNode { value: Some("3 items".into()), ..group() }));
        assert!(!wrapper(&RawNode { native_id: native_id(None, Some("editor".into()), true), ..group() }));
        assert!(!wrapper(&RawNode { role: "main", ..group() }));
    }

    #[test]
    fn takes_a_pages_element_id_only_in_the_page_and_when_there_is_no_accessibility_identifier() {
        let id = |identifier: Option<&str>, dom: Option<&str>, web: bool| {
            native_id(identifier.map(str::to_owned), dom.map(str::to_owned), web).map(|id| (id.kind, id.value))
        };
        assert_eq!(id(Some("save"), Some("save-button"), true), Some(("ax_identifier", "save".to_owned())));
        assert_eq!(id(None, Some("save-button"), true), Some(("dom_id", "save-button".to_owned())));
        assert_eq!(id(None, None, true), None);
        // A browser's toolbar button, outside the page.
        assert_eq!(id(None, Some("reload"), false), None);
    }

    #[test]
    fn never_reads_a_zero_size_node_as_outside() {
        // An open context menu on macOS 27: its `AXMenu` is 0x0 at the screen's corner, its items are in the window.
        assert!(!outside(Rect { x: 0.0, y: 1080.0, width: 0.0, height: 0.0 }, WINDOW));
    }

    #[test]
    fn waits_for_a_chromium_page_within_the_deadline_and_reads_it_as_missing_past_it() {
        let now = Instant::now();
        let deadline = now + Duration::from_secs(5);
        assert_eq!(pages_wait(Readiness::Ready, deadline), (None, false, false));
        let soon = now + Duration::from_secs(2);
        assert_eq!(pages_wait(Readiness::Settling { until: soon }, deadline), (Some(soon), false, false));
        assert_eq!(pages_wait(Readiness::Settling { until: deadline + Duration::from_secs(1) }, deadline), (None, true, true));
        assert_eq!(pages_wait(Readiness::Unreadable, deadline), (None, true, false));
    }

    #[test]
    fn tells_a_frame_whose_page_is_not_connected_from_an_empty_element() {
        // Chromium's frame while its renderer is busy, and once its page is in.
        assert!(unconnected_frame("AXGroup", None, 0));
        assert!(!unconnected_frame("AXGroup", None, 1));
        // An empty `<div>` or `<section>`, an empty `<fieldset>`, and an image.
        assert!(!unconnected_frame("AXGroup", Some("AXEmptyGroup"), 0));
        assert!(!unconnected_frame("AXGroup", Some("AXFieldset"), 0));
        assert!(!unconnected_frame("AXImage", None, 0));
    }

    #[test]
    fn counts_every_level_toward_max_depth_but_a_web_pages_wrappers() {
        // A native node, and a web page's node that is no wrapper, count.
        assert_eq!(level_below(3, false), 4);
        // A web page's wrapper does not.
        assert_eq!(level_below(3, true), 3);
        assert!(!past_reach(24, 24, 24));
        assert!(past_reach(25, 25, 24));
        // Wrappers deep in a page: within max_depth, past the recursion bound.
        assert!(!past_reach(10, MAX_TREE_DEPTH, 24));
        assert!(past_reach(10, MAX_TREE_DEPTH + 1, 24));
    }

    #[test]
    fn waits_for_the_page_of_a_window_that_holds_a_page_view_however_long_it_takes() {
        let now = Instant::now();
        let built = Some(now - Duration::from_secs(1));
        // A browser window whose tab's renderer is still busy, long after the switch.
        assert!(page_missing(0, true, built, now));
        // A browser's bubble or task manager: no page view.
        assert!(!page_missing(0, false, built, now));
        // Shortly after the switch, any window of the app.
        assert!(page_missing(0, false, Some(now + Duration::from_secs(1)), now));
        assert!(!page_missing(1, true, Some(now + Duration::from_secs(1)), now));
    }

    #[test]
    fn takes_a_chromium_page_as_still_building_only_until_the_renderer_says() {
        let now = Instant::now();
        assert!(building(Some(now + Duration::from_secs(1)), now));
        assert!(!building(Some(now), now));
        // A native app.
        assert!(!building(None, now));
    }
}
