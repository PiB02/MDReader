//! Confirmation demandée par une boîte de Windows : la page ne peut ni la remplir ni cliquer.

use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use windows_sys::Win32::UI::WindowsAndMessaging::{
    MessageBoxW, IDOK, MB_DEFBUTTON2, MB_ICONQUESTION, MB_OKCANCEL, MB_SETFOREGROUND,
};

/// Après un refus, les demandes sont ignorées un instant.
const QUIET: Duration = Duration::from_secs(1);
/// Un « OK » arrivé plus tôt n'a pas pu être lu : touche ou clic déjà en route, il vaut refus.
const READ: Duration = Duration::from_millis(1200);
/// Trois refus dans cette durée : la page insiste, plus aucune question pendant `SILENCE`.
const BURST: Duration = Duration::from_secs(60);
const SILENCE: Duration = Duration::from_secs(600);

#[derive(Default)]
struct Gate {
    shown: Option<Instant>,
    quiet_until: Option<Instant>,
    refusals: Vec<Instant>,
}

impl Gate {
    const fn new() -> Gate {
        Gate { shown: None, quiet_until: None, refusals: Vec::new() }
    }

    fn enter(&mut self, now: Instant) -> bool {
        if self.shown.is_some() || self.quiet_until.is_some_and(|until| now < until) {
            return false;
        }
        self.shown = Some(now);
        true
    }

    /// Ferme la question ; rend vrai si l'accord est retenu.
    fn leave(&mut self, now: Instant, pressed_ok: bool) -> bool {
        let read = self.shown.take().is_some_and(|at| now.duration_since(at) >= READ);
        if pressed_ok && read {
            self.refusals.clear();
            self.quiet_until = None;
            return true;
        }
        self.refusals.retain(|at| now.duration_since(*at) < BURST);
        self.refusals.push(now);
        let pause = if self.refusals.len() >= 3 { SILENCE } else { QUIET };
        self.quiet_until = Some(now + pause);
        false
    }
}

static GATE: Mutex<Gate> = Mutex::new(Gate::new());

fn gate() -> MutexGuard<'static, Gate> {
    GATE.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Vrai tant qu'une question est affichée : aucune autre boîte ne doit s'empiler dessus.
pub fn busy() -> bool {
    gate().shown.is_some()
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

/// Vrai seulement si l'utilisateur presse « OK » après avoir eu le temps de lire ; « Annuler »
/// est le choix par défaut. Jamais sur le fil de la fenêtre.
pub fn ask(owner: isize, title: &str, text: &str) -> bool {
    if !gate().enter(Instant::now()) {
        return false;
    }
    let (title, text) = (wide(title), wide(text));
    // SAFETY : fenêtre de l'application, chaînes UTF-16 terminées par zéro et vivantes pendant
    // l'appel.
    let answer = unsafe {
        MessageBoxW(
            owner as _,
            text.as_ptr(),
            title.as_ptr(),
            MB_OKCANCEL | MB_DEFBUTTON2 | MB_ICONQUESTION | MB_SETFOREGROUND,
        )
    };
    gate().leave(Instant::now(), answer == IDOK)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn une_question_a_la_fois_et_pause_apres_un_refus() {
        let start = Instant::now();
        let mut gate = Gate::default();
        assert!(gate.enter(start));
        assert!(!gate.enter(start + READ * 2));
        assert!(gate.leave(start + READ, true));
        assert!(gate.enter(start + READ));
        assert!(!gate.leave(start + READ * 2, false));
        assert!(!gate.enter(start + READ * 2 + QUIET / 2));
        assert!(gate.enter(start + READ * 2 + QUIET));
    }

    #[test]
    fn accord_trop_rapide_refuse() {
        let start = Instant::now();
        let mut gate = Gate::default();
        assert!(gate.enter(start));
        assert!(!gate.leave(start + READ - Duration::from_millis(1), true));
        assert!(!gate.enter(start + READ));
    }

    #[test]
    fn trois_refus_rapproches_coupent_les_questions() {
        let start = Instant::now();
        let mut gate = Gate::default();
        for turn in 0..3 {
            let at = start + QUIET * 2 * turn;
            assert!(gate.enter(at), "{turn}");
            assert!(!gate.leave(at, false));
        }
        let last = start + QUIET * 4;
        assert!(!gate.enter(last + SILENCE - Duration::from_millis(1)));
        assert!(gate.enter(last + SILENCE));
    }

    #[test]
    fn refus_espaces_sans_coupure() {
        let start = Instant::now();
        let mut gate = Gate::default();
        for turn in 0..5 {
            let at = start + BURST * turn;
            assert!(gate.enter(at), "{turn}");
            assert!(!gate.leave(at, false));
        }
    }
}
