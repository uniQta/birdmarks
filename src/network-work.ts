// Media and link resolution share a budget across all thread/quote processing.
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
        void Promise.resolve().then(task).then(resolve, reject).finally(() => {
          active--;
          next();
        });
      });
      next();
    });
  };
}

export const networkWork = createLimiter(3);
