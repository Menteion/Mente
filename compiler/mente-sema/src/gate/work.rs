//! What the gate goes through for its fixes, counted.
//!
//! An answer that holds for a whole reading or a whole proof is worked out once, however many
//! fixes ask for it: worked out again for each, a long function with one mistake in every line
//! would cost the cube of its length. So what is asked for each fix reads its lists through
//! [`List`] alone, which counts what it hands out, and `growth.rs` holds how the count grows.

/// A list that counts each element read from it.
pub(crate) struct List<T>(Vec<T>);

impl<T> List<T> {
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
