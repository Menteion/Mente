//! What the gate goes through for its fixes, counted.
//!
//! An answer that holds for a whole reading or a whole proof is worked out once, however many
//! fixes ask for it: worked out again for each, a long function with one mistake in every line
//! would cost the cube of its length. So the lists that grow with the errors of an item are each a
//! [`List`] where they are made: the errors known before a fix, those a reading or a proof leaves,
//! and the guards proven together. What reads one is counted, however it goes through it, and
//! `growth.rs` holds how the count grows. That a new list which grows with the errors is a `List`
//! too is held by review only: a loop over a plain `Vec` is not counted.

/// A list that counts each element read from it.
pub(crate) struct List<T>(Vec<T>);

impl<T> List<T> {
    pub(crate) fn new() -> List<T> {
        List(Vec::new())
    }

    pub(crate) fn len(&self) -> usize {
        self.0.len()
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(crate) fn push(&mut self, one: T) {
        self.0.push(one);
    }

    pub(crate) fn retain(&mut self, keep: impl FnMut(&T) -> bool) {
        went(self.0.len());
        self.0.retain(keep);
    }

    pub(crate) fn iter(&self) -> impl Iterator<Item = &T> + Clone {
        self.0.iter().inspect(|_| went(1))
    }
}

impl<T> IntoIterator for List<T> {
    type Item = T;
    type IntoIter = std::vec::IntoIter<T>;
    fn into_iter(self) -> Self::IntoIter {
        self.0.into_iter()
    }
}

impl<T> FromIterator<T> for List<T> {
    fn from_iter<I: IntoIterator<Item = T>>(of: I) -> List<T> {
        List(of.into_iter().collect())
    }
}

/// The text `src`, counted as gone through to its end: what splits a whole module takes it here.
pub(crate) fn whole(src: &str) -> &str {
    went(src.len());
    src
}

#[cfg(not(test))]
fn went(_: usize) {}

#[cfg(test)]
pub(crate) use counted::during;
#[cfg(test)]
use counted::went;

#[cfg(test)]
mod counted {
    use std::sync::atomic::{AtomicUsize, Ordering};

    thread_local! {
        /// A test's own: another runs on another thread.
        static WORK: AtomicUsize = const { AtomicUsize::new(0) };
    }

    /// Counts `n` more.
    pub(crate) fn went(n: usize) {
        WORK.with(|w| w.fetch_add(n, Ordering::Relaxed));
    }

    /// What `f` goes through, and what it gives.
    pub(crate) fn during<R>(f: impl FnOnce() -> R) -> (usize, R) {
        let before = WORK.with(|w| w.load(Ordering::Relaxed));
        let given = f();
        (WORK.with(|w| w.load(Ordering::Relaxed)) - before, given)
    }
}
