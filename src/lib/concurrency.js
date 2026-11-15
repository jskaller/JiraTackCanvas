/** Run `work` over `items` with bounded concurrency, preserving order. */
export async function mapLimit(items, limit, work) {
  const list = Array.isArray(items) ? items : [];
  const results = new Array(list.length);
  let next = 0;
  const workers = new Array(Math.max(1, Math.min(limit, list.length))).fill(null).map(async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= list.length) return;
      results[index] = await work(list[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}
