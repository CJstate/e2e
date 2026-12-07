//! The rules a read applies inside a Chromium page: wrappers that don't count, element ids, frames whose page is not
//! connected yet, and whether a window's page is still missing.

use super::{MAX_TREE_DEPTH, NativeId, RawNode, Read, missed};
use crate::ax::{self, Element, Value};
use crate::renderer::Readiness;
use std::time::Instant;

/// Whether a node of a web page may be a frame whose page Chromium has not connected yet, as while the frame's renderer is
/// busy: a group with no children and no subrole, where an empty element is an `AXEmptyGroup`. What it shows is in no
/// read, so a screenshot paints it over. A focusable empty element reads the same, and is painted over too.
pub(super) fn unconnected_frame(ax_role: &str, subrole: Option<&str>, children: usize) -> bool {
    ax_role == "AXGroup" && subrole.is_none() && children == 0
}

/// The level a node's children are read at. A page nests its controls in unnamed wrappers (a `<div>` with no role) far
/// deeper than a native window does: a wrapper's children are at its own level, so a dense web app reads as deep as the
/// controls in it.
pub(super) fn level_below(level: usize, web_wrapper: bool) -> usize {
    if web_wrapper { level } else { level + 1 }
}

/// Whether a node at `level` (the levels that count toward `max_depth`) and `depth` (every level) is past what a read
/// walks: `MAX_TREE_DEPTH` bounds the recursion, wrappers included.
pub(super) fn past_reach(level: usize, depth: usize, max_depth: usize) -> bool {
    level > max_depth || depth > MAX_TREE_DEPTH
}

/// Where a node sits: how many levels down, and whether in a web page.
#[derive(Clone, Copy)]
pub(super) struct At {
    pub(super) depth: usize,
    pub(super) web: bool,
}

/// Whether a node of a web page is a wrapper nothing reads: a group with no name, value, description, id, or ref.
/// Chromium gives a `<div>` an empty value.
pub(super) fn wrapper(node: &RawNode) -> bool {
    node.role == "group"
        && node.ref_id.is_none()
        && node.name.is_none()
        && node.value.as_deref().is_none_or(|value| value.trim().is_empty())
        && node.description.is_none()
        && node.native_id.is_none()
}

/// Whether a node has nothing to name it by: no title, label, description, or id.
pub(super) fn unnamed(read: &Read) -> bool {
    read.title.is_none() && read.title_element.is_none() && read.description.is_none() && read.identifier.is_none() && read.dom_identifier.is_none()
}

/// A node's developer id: its `AXIdentifier`, else, in a web page (`web`), its element `id`. A browser's own toolbar
/// answers element ids too (`reload`), which would make a page's control of that id ambiguous.
pub(super) fn native_id(identifier: Option<String>, dom_identifier: Option<String>, web: bool) -> Option<NativeId> {
    identifier.map(|value| NativeId { kind: "ax_identifier", value }).or_else(|| dom_identifier.filter(|_| web).map(|value| NativeId { kind: "dom_id", value }))
}

/// Whether a Chromium view is of a class (`AXDOMClassList`, which lists a view's class as a page's element lists its CSS
/// classes).
/// A read the app did not answer in time is no proof the class is missing.
pub(super) fn holds_class(element: &Element, class: &str) -> Result<bool, ax::AXError> {
    match element.attribute("AXDOMClassList") {
        Ok(Value::Array(classes)) => Ok(classes.iter().any(|item| item.text() == Some(class))),
        Err(error) if missed(error) => Err(error),
        _ => Ok(false),
    }
}

/// Whether a window read with no page in it is still waiting for one: it holds the view a page goes in, or Chromium may
/// still be building the page's tree at `now`.
pub(super) fn page_missing(pages: usize, hosts_page: bool, building_until: Option<Instant>, now: Instant) -> bool {
    pages == 0 && (hosts_page || building(building_until, now))
}

/// Whether Chromium may still be building a page's tree at `now`, from `renderer::Prepared::building_until`.
pub(super) fn building(building_until: Option<Instant>, now: Instant) -> bool {
    building_until.is_some_and(|until| now < until)
}

/// What a read does about the pages of a Chromium app (`renderer`): the instant it waits for before it reads, and whether
/// the pages are missing from the read, and missing because they read whole only past the read's deadline.
pub(super) fn pages_wait(readiness: Readiness, deadline: Instant) -> (Option<Instant>, bool, bool) {
    match readiness {
        Readiness::Ready => (None, false, false),
        Readiness::Settling { until } if until <= deadline => (Some(until), false, false),
        Readiness::Settling { .. } => (None, true, true),
        Readiness::Unreadable => (None, true, false),
    }
}

#[cfg(test)]
mod tests {
    use super::{building, level_below, native_id, page_missing, pages_wait, past_reach, unconnected_frame, wrapper};
    use crate::renderer::Readiness;
    use crate::snapshot::{MAX_TREE_DEPTH, RawNode};
    use std::time::{Duration, Instant};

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
