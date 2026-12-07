//! The app's status items: what it puts at the right of the menu bar (an `NSStatusItem`). Accessibility lists them
//! under the app's `AXExtrasMenuBar`, in no window: each item, the menu it has, and a popover it shows. They are read
//! as a snapshot of their own, a `menubar` of one node per item, which `surface.ts` puts beside the window's.

use crate::ax::{self, AXError, Element, Value};
use crate::failure::{Failure, Outcome, codes};
use crate::refs::Home;
use crate::snapshot::{MAX_CHILDREN, RawNode, RawSnapshot, Request, Walk, still_trusted};
use crate::windows;

/// The level of a status item in its snapshot: under the app, and under the `menubar` that holds the items.
const ITEM_LEVEL: usize = 3;

/// Reads the app's status items; `None` for an app that shows none. A read the app did not answer in time fails, and
/// can be made again: it is no proof the app shows none.
pub fn snapshot(request: Request) -> Outcome<Option<RawSnapshot>> {
    let app = Element::application(request.pid);
    let bar = match app.attribute("AXExtrasMenuBar") {
        Ok(Value::Element(bar)) => bar,
        Err(error) => return answered(error).map(|()| None),
        Ok(_) => return Ok(None),
    };
    let items = match children(&bar) {
        // A list that could not be read is an empty one here, which a lost permission also gives.
        Ok(items) if items.is_empty() => return still_trusted("the status items").map(|()| None),
        Ok(items) => items,
        Err(error) => return answered(error).map(|()| None),
    };
    // A menu on screen is a window of the app at the menu level: with none, every status menu is closed, and no
    // item's menu is asked where it is.
    let menus_open = windows::open_menus(request.pid) > 0;
    let mut walk = Walk::begin(&request, Home::StatusItems);
    let mut nodes = Vec::new();
    for item in &items {
        // Each read of an item waits on the app: past the deadline the rest are left unread, and the read says so.
        if walk.expired() {
            walk.lose();
            break;
        }
        let open = match item_menu(item, menus_open) {
            Ok(Some((menu, false))) => {
                // A closed menu still lists every item it has, none of them on screen.
                walk.leave_out(menu);
                Some(false)
            }
            Ok(Some((_, true))) => Some(true),
            Ok(None) => None,
            // A menu the app did not answer about is not a closed one: the read has a hole.
            Err(_) => {
                walk.lose();
                continue;
            }
        };
        // Nothing clips a status item: it sits in the menu bar, outside every window.
        let Some(mut node) = walk.node(item, ITEM_LEVEL, false, None) else { continue };
        // At the depth limit an item's children are counted, not read: its closed menu is none of what was left unread.
        if open == Some(false) {
            node.children_count = node.children_count.map(|count| count - 1).filter(|count| *count > 0);
        }
        node.states.extend(open.map(|open| if open { "expanded" } else { "collapsed" }));
        // An item that shows only an image, and gives it no description, has its tooltip for a name, as on the web a
        // `title` names a control with no other name.
        if node.name.is_none() {
            node.name = node.hint.take();
        }
        nodes.push(node);
    }
    still_trusted("the status items")?;
    let menubar = RawNode { role: "menubar", children: nodes, ..RawNode::default() };
    Ok(Some(walk.finish(RawNode { role: "application", children: vec![menubar], ..RawNode::default() }, None)))
}

/// `Ok` for a failed read that is the element's own answer (the app has no such element, or it is gone); the failure
/// of one the app did not answer in time.
fn answered(error: AXError) -> Outcome<()> {
    if error != ax::AX_CANNOT_COMPLETE {
        // Without the Accessibility permission every read fails like an element that is not there.
        return still_trusted("the status items");
    }
    Err(Failure::refused(codes::APP_UNRESPONSIVE, "the app did not answer in time").with_details(serde_json::json!({ "retryable": true })))
}

/// The menu a status item has, and whether it is open; `None` for an item with no menu, such as one that shows a
/// popover. `menus_open` is whether the app has any menu on screen: with none, the menu is closed, unasked.
fn item_menu(item: &Element, menus_open: bool) -> Result<Option<(Element, bool)>, AXError> {
    let Some(menu) = menu(item)? else { return Ok(None) };
    let open = menus_open && showing(&menu)?;
    Ok(Some((menu, open)))
}

/// The menu a status item has, open or closed. A stall fails as the AX error.
pub fn menu(item: &Element) -> Result<Option<Element>, AXError> {
    for child in children(item)? {
        match child.attribute("AXRole") {
            Ok(role) if role.text() == Some("AXMenu") => return Ok(Some(child)),
            // A child that did not say what it is may be the menu.
            Err(error @ ax::AX_CANNOT_COMPLETE) => return Err(error),
            _ => {}
        }
    }
    Ok(None)
}

/// Whether a status item's menu is on screen. The item always lists its menu, with every item in it: only one on
/// screen has a place there. A stall, or an element gone meanwhile, fails as the AX error.
pub fn showing(menu: &Element) -> Result<bool, AXError> {
    let mut frames = vec![menu.read_frame()?];
    if !placed(&frames) {
        for entry in children(menu)? {
            frames.push(entry.read_frame()?);
        }
    }
    Ok(placed(&frames))
}

fn children(element: &Element) -> Result<Vec<Element>, AXError> {
    match element.elements("AXChildren", MAX_CHILDREN) {
        Ok(children) => Ok(children),
        Err(error @ (ax::AX_CANNOT_COMPLETE | ax::AX_INVALID_ELEMENT)) => Err(error),
        Err(_) => Ok(Vec::new()),
    }
}

/// Whether a menu has a place on screen, from its frame and its items': a closed one reports no size for any of them,
/// and an open one can report none for itself while its items have theirs.
fn placed(frames: &[Option<(f64, f64, f64, f64)>]) -> bool {
    frames.iter().flatten().any(|(_, _, width, height)| *width > 0.0 && *height > 0.0)
}

#[cfg(test)]
mod tests {
    use super::placed;

    #[test]
    fn reads_a_menu_as_open_only_while_it_or_an_item_has_a_place_on_screen() {
        // Closed: macOS parks the menu and its items at the bottom of the screen with no size.
        assert!(!placed(&[Some((0.0, 1080.0, 0.0, 0.0)), Some((0.0, 1080.0, 0.0, 0.0))]));
        assert!(placed(&[Some((1406.0, 31.0, 136.0, 117.0))]));
        // An open menu that reports no frame of its own, as macOS 27 does for some, still has items with theirs.
        assert!(placed(&[Some((0.0, 1080.0, 0.0, 0.0)), Some((1406.0, 36.0, 136.0, 24.0))]));
        assert!(!placed(&[None, None]));
        assert!(!placed(&[]));
    }
}
