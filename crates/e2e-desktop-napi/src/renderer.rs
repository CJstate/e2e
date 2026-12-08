//! Web content in Chromium apps: Electron apps and Chromium browsers. Chromium
//! builds the accessibility tree of its pages only once an assistive client
//! asks for it, so until then such a window reads as its frame and the app's
//! own native controls, with no page in it. The client asks on the
//! application element: Electron takes `AXManualAccessibility`, a Chromium
//! browser `AXEnhancedUserInterface`.
//!
//! Every native app answers that `AXEnhancedUserInterface` can be set, and the
//! write changes how some of them animate and place their windows, so neither
//! attribute is touched in an app whose process starts no Chromium renderer
//! (`--type=renderer`) and whose bundle ships none of Chromium's renderer helper.
//! An app that ships it is switched on before its first renderer runs: an
//! Electron app can show a native dialog before it opens a window with a page,
//! and a window with no page in it yet reads in part (`page_host`). Chromium switches to its complete tree about two
//! seconds after the write, and the write's own answer says little: a browser
//! answers `kAXErrorNotImplemented` to a write it applied, and Electron reads
//! its attribute back as false after one. A browser's write is judged by
//! reading the attribute back, Electron's by its answer, and the read that
//! follows waits the two seconds out.

use crate::ax::{self, AXError, Element};
use crate::{launch, process};
use objc2_app_kit::NSRunningApplication;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Electron's switch.
const MANUAL: &str = "AXManualAccessibility";
/// A Chromium browser's switch, which every native app also lists.
const ENHANCED: &str = "AXEnhancedUserInterface";

/// How long after the write Chromium has built its pages' trees: its two-second debounce, and a margin.
const SETTLE: Duration = Duration::from_millis(2_500);

/// How long after that a page with nothing in it reads as one Chromium is still building, not as an empty page.
const BUILDING: Duration = Duration::from_secs(3);

/// How long a process found to start no renderer, of a bundle with no renderer helper, is taken for a native app before
/// it is checked again: an app can embed Chromium in a layout that bundle check does not know.
const RECHECK: Duration = Duration::from_secs(1);

/// The argument Chromium starts each page's renderer process with.
const RENDERER: &str = "--type=renderer";

/// What a read of a process's windows can rely on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Readiness {
    /// A native app, or a Chromium app whose pages are readable.
    Ready,
    /// A Chromium app whose pages were switched on less than `SETTLE` ago: they read in part until `until`.
    Settling { until: Instant },
    /// A Chromium app whose pages could not be switched on, or that did not answer in time: they are missing from a
    /// read of its windows, which is no complete read.
    Unreadable,
}

/// What `prepare` found.
#[derive(Debug, PartialEq, Eq)]
pub struct Prepared {
    pub readiness: Readiness,
    /// Until when a page with no content is one Chromium is still building.
    pub building_until: Option<Instant>,
    /// The class of the view a window of this Chromium app holds its page in (`AXDOMClassList`): such a window with no
    /// page in it waits for a renderer, however long that takes. `None` for a native app.
    pub page_host: Option<&'static str>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    /// Starts no Chromium renderer, as of this instant.
    Native(Instant),
    /// An Electron app: it lists `AXManualAccessibility` as settable.
    Electron,
    /// A Chromium browser: it starts renderers, and takes `AXEnhancedUserInterface`.
    Browser,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct State {
    kind: Kind,
    /// From when the app's pages are readable: the write and `SETTLE`, or the moment they were found on.
    readable_from: Option<Instant>,
    /// Whether the app's bundle ships Chromium's renderer helper, once its bundle was found: it cannot change while the
    /// process runs, and a native app is classified again every `RECHECK`.
    chromium_bundle: Option<bool>,
}

/// What `advance` asks of an app.
trait App {
    fn starts_renderers(&self) -> bool;
    /// Whether the app's bundle ships Chromium's renderer helper; `None` while the app's bundle cannot be found.
    fn chromium_bundle(&self) -> Option<bool>;
    fn settable(&self, attribute: &str) -> Result<bool, AXError>;
    fn read(&self, attribute: &str) -> Result<Option<bool>, AXError>;
    fn write(&self, attribute: &str) -> Result<(), AXError>;
}

struct Live {
    pid: i32,
    element: Element,
}

impl App for Live {
    fn starts_renderers(&self) -> bool {
        process::has_child_with_argument(self.pid, RENDERER)
    }

    fn chromium_bundle(&self) -> Option<bool> {
        NSRunningApplication::runningApplicationWithProcessIdentifier(self.pid)
            .and_then(|app| app.bundleURL())
            .and_then(|url| url.path())
            .map(|path| launch::chromium_app(Path::new(&path.to_string())))
    }

    fn settable(&self, attribute: &str) -> Result<bool, AXError> {
        self.element.settable(attribute)
    }

    fn read(&self, attribute: &str) -> Result<Option<bool>, AXError> {
        match self.element.attribute(attribute) {
            Ok(value) => Ok(value.boolean()),
            Err(error @ (ax::AX_CANNOT_COMPLETE | ax::AX_INVALID_ELEMENT | ax::AX_API_DISABLED)) => Err(error),
            Err(_) => Ok(None),
        }
    }

    fn write(&self, attribute: &str) -> Result<(), AXError> {
        self.element.set_bool(attribute, true)
    }
}

/// What is known of each process, each behind a lock of its own.
type Known = Arc<Mutex<Option<State>>>;

fn states() -> &'static Mutex<HashMap<(i32, u64), Known>> {
    static STATES: OnceLock<Mutex<HashMap<(i32, u64), Known>>> = OnceLock::new();
    STATES.get_or_init(Mutex::default)
}

/// Switches on the pages of a Chromium app before a read of its windows, and says what the read can rely on. A native
/// app is left as it is.
pub fn prepare(pid: i32) -> Prepared {
    // Keyed by start time too: the OS gives a later process the same id.
    let Some(started) = process::started(pid) else { return ready() };
    let known = Arc::clone(states().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).entry((pid, started)).or_default());
    // Held across the app's answers, which can take seconds each, so two reads of one app (one a caller gave up on) take
    // turns: the second must not find the switch the first just wrote on and read before it settles. A read of another
    // app waits on none of them.
    let mut known = known.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let (state, prepared) = advance(*known, &Live { pid, element: Element::application(pid) }, &Instant::now);
    *known = state;
    prepared
}

/// Drops what is known of a process that quit.
pub fn forget_process(pid: i32) {
    states().lock().unwrap_or_else(|poisoned| poisoned.into_inner()).retain(|(known, _), _| *known != pid);
}

fn ready() -> Prepared {
    Prepared { readiness: Readiness::Ready, building_until: None, page_host: None }
}

/// A read of an app whose pages could not be switched on, or that did not answer in time. `kind` is what the app is
/// known to be, when that is told: a Chromium app's pages that do read are still pages, whose controls take a page's
/// input (a number input's text, not a number).
fn unreadable(previous: Option<State>, kind: Option<Kind>) -> (Option<State>, Prepared) {
    (previous, Prepared { readiness: Readiness::Unreadable, building_until: None, page_host: kind.and_then(page_host) })
}

/// The class of the view a window of a Chromium app holds its page in. Every window of an Electron app is a web page's
/// (its native dialogs are AppKit's, with no class list), and a browser window holds its tab's page in its contents
/// container; a browser's other windows (a bubble, the task manager) hold none.
fn page_host(kind: Kind) -> Option<&'static str> {
    match kind {
        Kind::Electron => Some("RootView"),
        Kind::Browser => Some("ContentsContainerView"),
        Kind::Native(_) => None,
    }
}

/// What a read can rely on in an app whose pages are readable from `from`.
fn readable(kind: Kind, from: Instant, now: Instant) -> (Option<State>, Prepared) {
    let readiness = if now < from { Readiness::Settling { until: from } } else { Readiness::Ready };
    (
        Some(State { kind, readable_from: Some(from), chromium_bundle: None }),
        Prepared { readiness, building_until: Some(from + BUILDING), page_host: page_host(kind) },
    )
}

/// Which kind of app this is; `None` when that cannot be told yet: it did not answer in time. `chromium_bundle` is what
/// is known of the app's bundle, filled in once the bundle is found: an app LaunchServices doesn't list yet, as just
/// after its launch, is looked at again on the next check.
fn classify(app: &impl App, chromium_bundle: &mut Option<bool>, now: Instant) -> Option<Kind> {
    // A process check, which sends the app nothing: an app that starts no renderer and ships none is never asked about
    // either switch.
    if !app.starts_renderers() {
        if chromium_bundle.is_none() {
            *chromium_bundle = app.chromium_bundle();
        }
        if *chromium_bundle != Some(true) {
            return Some(Kind::Native(now));
        }
    }
    for (attribute, kind) in [(MANUAL, Kind::Electron), (ENHANCED, Kind::Browser)] {
        match app.settable(attribute) {
            Ok(true) => return Some(kind),
            Err(ax::AX_CANNOT_COMPLETE | ax::AX_API_DISABLED) => return None,
            _ => {}
        }
    }
    Some(Kind::Native(now))
}

/// One step: from what was known of an app and what it answers now, what is known next and what a read can rely on.
/// `clock` is read again after a write: the app's answers before it can take seconds, which do not count toward
/// `SETTLE`.
fn advance(previous: Option<State>, app: &impl App, clock: &dyn Fn() -> Instant) -> (Option<State>, Prepared) {
    let now = clock();
    let mut chromium_bundle = previous.and_then(|state| state.chromium_bundle);
    let kind = match previous.map(|state| state.kind) {
        Some(Kind::Native(at)) if now < at + RECHECK => return (previous, ready()),
        Some(kind @ (Kind::Electron | Kind::Browser)) => kind,
        _ => match classify(app, &mut chromium_bundle, now) {
            Some(kind) => kind,
            None => return unreadable(previous, None),
        },
    };
    let from = previous.filter(|state| state.kind == kind).and_then(|state| state.readable_from);
    match kind {
        Kind::Native(_) => (Some(State { kind, readable_from: None, chromium_bundle }), ready()),
        // Electron reads its switch back as false after a write it applied: once written, it is not read again.
        Kind::Electron => match from {
            Some(from) => readable(kind, from, now),
            None => match app.read(MANUAL) {
                // On already: another assistive client asked for the complete tree.
                Ok(Some(true)) => readable(kind, now, now),
                Err(_) => unreadable(previous, Some(kind)),
                Ok(_) => match app.write(MANUAL) {
                    Ok(()) => readable(kind, clock() + SETTLE, now),
                    Err(_) => unreadable(previous, Some(kind)),
                },
            },
        },
        // A browser's switch is read every time: a window manager can turn it off while it moves a window.
        Kind::Browser => match app.read(ENHANCED) {
            Ok(Some(true)) => readable(kind, from.unwrap_or(now), now),
            Err(_) => unreadable(previous, Some(kind)),
            Ok(_) => {
                // The write's answer is no evidence: a browser answers kAXErrorNotImplemented to a write it applied.
                let _ = app.write(ENHANCED);
                let from = clock() + SETTLE;
                match app.read(ENHANCED) {
                    Ok(Some(true)) => readable(kind, from, now),
                    // The write may have applied though the read back failed: a later read that finds the switch on still
                    // waits out `SETTLE` from this write.
                    _ => unreadable(Some(State { kind, readable_from: Some(from), chromium_bundle: None }), Some(kind)),
                }
            }
        },
    }
}

#[cfg(test)]
mod tests {
    use super::{App, BUILDING, ENHANCED, Kind, MANUAL, Prepared, RECHECK, Readiness, SETTLE, State, advance};
    use crate::ax::{self, AXError};
    use std::cell::{Cell, RefCell};
    use std::time::{Duration, Instant};

    /// An app that answers from fixed values, and records what was written to it.
    struct Fake {
        renderers: bool,
        chromium: Option<bool>,
        bundle_asked: Cell<usize>,
        settable: Vec<&'static str>,
        /// What each read of the switch answers, in turn; the last answer repeats.
        reads: RefCell<Vec<Result<Option<bool>, AXError>>>,
        write: Result<(), AXError>,
        writes: RefCell<Vec<String>>,
        asked: Cell<usize>,
    }

    impl Fake {
        fn new(renderers: bool, settable: &[&'static str], reads: &[Result<Option<bool>, AXError>]) -> Self {
            Self {
                renderers,
                chromium: Some(false),
                bundle_asked: Cell::new(0),
                settable: settable.to_vec(),
                reads: RefCell::new(reads.to_vec()),
                write: Ok(()),
                writes: RefCell::default(),
                asked: Cell::new(0),
            }
        }
    }

    impl App for Fake {
        fn starts_renderers(&self) -> bool {
            self.renderers
        }

        fn chromium_bundle(&self) -> Option<bool> {
            self.bundle_asked.set(self.bundle_asked.get() + 1);
            self.chromium
        }

        fn settable(&self, attribute: &str) -> Result<bool, AXError> {
            self.asked.set(self.asked.get() + 1);
            Ok(self.settable.contains(&attribute))
        }

        fn read(&self, _: &str) -> Result<Option<bool>, AXError> {
            self.asked.set(self.asked.get() + 1);
            let mut reads = self.reads.borrow_mut();
            if reads.len() > 1 { reads.remove(0) } else { reads[0] }
        }

        fn write(&self, attribute: &str) -> Result<(), AXError> {
            self.asked.set(self.asked.get() + 1);
            self.writes.borrow_mut().push(attribute.to_owned());
            self.write
        }
    }

    #[test]
    fn never_asks_an_app_that_starts_no_renderer_about_either_switch() {
        let now = Instant::now();
        // A native app lists AXEnhancedUserInterface as settable too.
        let app = Fake::new(false, &[ENHANCED], &[Ok(Some(false))]);
        let (state, prepared) = advance(None, &app, &|| now);
        assert_eq!(prepared.readiness, Readiness::Ready);
        assert_eq!(app.asked.get(), 0);
        assert!(matches!(state, Some(State { kind: Kind::Native(_), .. })));
        // Checked again only after RECHECK.
        let (_, again) = advance(state, &app, &|| now + RECHECK / 2);
        assert_eq!(again.readiness, Readiness::Ready);
        // Its bundle is looked at once: a recheck looks for renderers only.
        let (rechecked, _) = advance(state, &app, &|| now + RECHECK);
        let _ = advance(rechecked, &app, &|| now + RECHECK * 2);
        assert_eq!(app.bundle_asked.get(), 1);
        // A bundle not found yet is looked for again on the next check.
        let mut launching = Fake::new(false, &[MANUAL], &[Ok(Some(false))]);
        launching.chromium = None;
        let (unfound, _) = advance(None, &launching, &|| now);
        launching.chromium = Some(true);
        let (found, switched) = advance(unfound, &launching, &|| now + RECHECK);
        assert_eq!(found.map(|state| state.kind), Some(Kind::Electron));
        assert!(matches!(switched.readiness, Readiness::Settling { .. }));
        let late = Fake::new(true, &[ENHANCED], &[Ok(Some(false)), Ok(Some(true))]);
        let (state, prepared) = advance(state, &late, &|| now + RECHECK);
        assert_eq!(state.map(|state| state.kind), Some(Kind::Browser));
        assert!(matches!(prepared.readiness, Readiness::Settling { .. }));
    }

    #[test]
    fn switches_electron_on_once_and_waits_out_the_debounce() {
        let now = Instant::now();
        // Electron reads its switch back as false after a write it applied.
        let app = Fake::new(true, &[MANUAL, ENHANCED], &[Ok(Some(false))]);
        let (state, prepared) = advance(None, &app, &|| now);
        assert_eq!(
            prepared,
            Prepared { readiness: Readiness::Settling { until: now + SETTLE }, building_until: Some(now + SETTLE + BUILDING), page_host: Some("RootView") }
        );
        assert_eq!(app.writes.borrow().as_slice(), [MANUAL]);
        let (state, prepared) = advance(state, &app, &|| now + SETTLE);
        assert_eq!(prepared.readiness, Readiness::Ready);
        assert_eq!(app.writes.borrow().len(), 1);
        let (_, prepared) = advance(state, &app, &|| now + SETTLE + BUILDING);
        assert_eq!(prepared.building_until, Some(now + SETTLE + BUILDING));
    }

    #[test]
    fn takes_a_switch_found_on_as_readable_at_once() {
        let now = Instant::now();
        for (settable, kind, host) in [(&[MANUAL][..], Kind::Electron, "RootView"), (&[ENHANCED][..], Kind::Browser, "ContentsContainerView")] {
            let app = Fake::new(true, settable, &[Ok(Some(true))]);
            let (state, prepared) = advance(None, &app, &|| now);
            assert_eq!(prepared, Prepared { readiness: Readiness::Ready, building_until: Some(now + BUILDING), page_host: Some(host) });
            assert_eq!(state.map(|state| state.kind), Some(kind));
            assert!(app.writes.borrow().is_empty());
        }
    }

    #[test]
    fn judges_a_browsers_write_by_reading_it_back() {
        let now = Instant::now();
        // The write answers kAXErrorNotImplemented, and applied.
        let mut app = Fake::new(true, &[ENHANCED], &[Ok(Some(false)), Ok(Some(true))]);
        app.write = Err(ax::AX_NOT_IMPLEMENTED);
        let (_, prepared) = advance(None, &app, &|| now);
        assert_eq!(prepared.readiness, Readiness::Settling { until: now + SETTLE });
        // A write the browser did not apply reads back false: its pages stay unreadable, and the next read tries again.
        let refused = Fake::new(true, &[ENHANCED], &[Ok(Some(false))]);
        let (state, prepared) = advance(None, &refused, &|| now);
        assert_eq!(prepared.readiness, Readiness::Unreadable);
        let (_, _) = advance(state, &refused, &|| now + Duration::from_millis(10));
        assert_eq!(refused.writes.borrow().len(), 2);
        // A write that applied, though its read back stalled: the next read finds the switch on and still waits.
        let stalled = Fake::new(true, &[ENHANCED], &[Ok(Some(false)), Err(ax::AX_CANNOT_COMPLETE), Ok(Some(true))]);
        let (state, prepared) = advance(None, &stalled, &|| now);
        assert_eq!(prepared.readiness, Readiness::Unreadable);
        // Its pages that do read are still a browser's.
        assert_eq!(prepared.page_host, Some("ContentsContainerView"));
        let (_, prepared) = advance(state, &stalled, &|| now + Duration::from_millis(10));
        assert_eq!(prepared.readiness, Readiness::Settling { until: now + SETTLE });
        // So are those of a browser whose switch read stalls once it was found on.
        let found = Fake::new(true, &[ENHANCED], &[Ok(Some(true)), Err(ax::AX_CANNOT_COMPLETE)]);
        let (state, _) = advance(None, &found, &|| now);
        let (_, prepared) = advance(state, &found, &|| now + SETTLE);
        assert_eq!(prepared, Prepared { readiness: Readiness::Unreadable, building_until: None, page_host: Some("ContentsContainerView") });
    }

    #[test]
    fn switches_a_browser_on_again_after_something_turned_it_off() {
        let now = Instant::now();
        let app = Fake::new(true, &[ENHANCED], &[Ok(Some(false)), Ok(Some(true)), Ok(Some(true)), Ok(Some(false)), Ok(Some(true))]);
        let (state, _) = advance(None, &app, &|| now);
        let (state, prepared) = advance(state, &app, &|| now + SETTLE);
        assert_eq!(prepared.readiness, Readiness::Ready);
        let later = now + SETTLE + BUILDING;
        let (_, prepared) = advance(state, &app, &|| later);
        assert_eq!(prepared.readiness, Readiness::Settling { until: later + SETTLE });
        assert_eq!(app.writes.borrow().len(), 2);
    }

    #[test]
    fn reads_an_app_that_does_not_answer_as_unreadable_and_asks_again() {
        let now = Instant::now();
        let stalled = Fake::new(true, &[MANUAL], &[Err(ax::AX_CANNOT_COMPLETE)]);
        let (state, prepared) = advance(None, &stalled, &|| now);
        assert_eq!(prepared.readiness, Readiness::Unreadable);
        assert_eq!(prepared.page_host, Some("RootView"));
        assert_eq!(state, None);
        let mut refused = Fake::new(true, &[MANUAL], &[Ok(Some(false))]);
        refused.write = Err(ax::AX_FAILURE);
        let (state, prepared) = advance(None, &refused, &|| now);
        assert_eq!(prepared.readiness, Readiness::Unreadable);
        assert_eq!(state, None);
    }

    #[test]
    fn switches_on_a_chromium_app_whose_first_renderer_does_not_run_yet() {
        let now = Instant::now();
        // An Electron app can show a native dialog before its first window: its windows with no page read in part, and
        // the dialog reads whole once the tree settles.
        let mut app = Fake::new(false, &[MANUAL, ENHANCED], &[Ok(Some(false))]);
        app.chromium = Some(true);
        let (state, prepared) = advance(None, &app, &|| now);
        assert_eq!(prepared.readiness, Readiness::Settling { until: now + SETTLE });
        assert_eq!(prepared.page_host, Some("RootView"));
        assert_eq!(state.map(|state| state.kind), Some(Kind::Electron));
        assert_eq!(app.writes.borrow().as_slice(), [MANUAL]);
    }

    #[test]
    fn counts_the_settling_time_from_after_the_write() {
        let now = Instant::now();
        // Each answer of a busy app takes a second.
        let ticks = Cell::new(0);
        let clock = || {
            ticks.set(ticks.get() + 1);
            now + Duration::from_secs(ticks.get() - 1)
        };
        let app = Fake::new(true, &[MANUAL], &[Ok(Some(false))]);
        let (_, prepared) = advance(None, &app, &clock);
        assert_eq!(prepared.readiness, Readiness::Settling { until: now + Duration::from_secs(1) + SETTLE });
    }
}
