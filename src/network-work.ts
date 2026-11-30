// Separate budgets, each shared across all thread/quote processing.
// X API pagination and its existing delays are managed separately.
export function createLimiter(concurrency: number) {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error("Concurrency must be a positive integer");
  }
  let active = 0;
  const queue: Array<() => void> = [];
  function next() {
    while (active < concurrency && queue.length) queue.shift()!();
  }
  return function run<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      queue.push(() => {
        active++;
        // Begin work as soon as its slot is granted, including when another
        // limiter wraps this one. The async wrapper also catches sync throws.
        void (async () => task())().then(resolve, reject).finally(() => {
          active--;
          next();
        });
      });
      next();
    });
  };
}

export const mediaWork = createLimiter(3);
// Acquire this before mediaWork: queued videos must not occupy media slots.
export const videoWork = createLimiter(2);
export const linkWork = createLimiter(2);
