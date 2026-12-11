// Lazily renders page thumbnails as their cards scroll into view.
import { renderPage, thumbQueue } from '../pdf.js';

export function lazyThumbs({ maxWidth = 150, maxHeight = 190 } = {}) {
  const queue = thumbQueue();
  const pending = new Map(); // element -> job
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const job = pending.get(e.target);
        if (!job) continue;
        pending.delete(e.target);
        io.unobserve(e.target);
        queue.add(job);
      }
    },
    { rootMargin: '400px' },
  );
  return {
    // holder gets the canvas once rendered. getPage returns a pdf.js page.
    watch(holder, getPage, onDone) {
      pending.set(holder, async () => {
        const page = await getPage();
        const canvas = await renderPage(page, { maxWidth, maxHeight });
        holder.replaceChildren(canvas);
        onDone?.(canvas);
      });
      io.observe(holder);
    },
    destroy() {
      queue.cancel();
      io.disconnect();
      pending.clear();
    },
  };
}
