import {api} from './api';
import type {Paper} from './api';

export type Analysis = NonNullable<Paper['analysis']>;
type Pending = {direction: string; id: string; resolve: (value?: Analysis) => void};

const cache = new Map<string, Analysis>();
let queue: Pending[] = [];
let timer = 0;
let running = false;
let stopped = '';  // 模型不可用、额度用完时，这次打开页面就不再请求

/**
 * 卡片滚到眼前时才请求中文标题、摘要译文和推荐理由；250 毫秒内的请求合并成一批（每批最多 8 篇），
 * 一批完成再发下一批。结果在服务器上也有缓存，下次打开直接显示。
 */
export function requestAnalysis(direction: string, id: string): Promise<Analysis | undefined> {
  if (!direction || stopped) return Promise.resolve(undefined);
  const key = direction + ':' + id;
  if (cache.has(key)) return Promise.resolve(cache.get(key));
  return new Promise(resolve => {
    queue.push({direction, id, resolve});
    clearTimeout(timer);
    timer = window.setTimeout(() => void flush(), 250);
  });
}

async function flush() {
  if (running || !queue.length) return;
  running = true;
  const direction = queue[0].direction;
  const batch = queue.filter(item => item.direction === direction).slice(0, 8);
  queue = queue.filter(item => !batch.includes(item));
  try {
    const result = await api<{items: Record<string, Analysis>; error: string}>('/daily/annotate', 'POST',
      {direction_id: direction, ids: [...new Set(batch.map(item => item.id))]});
    for (const [id, value] of Object.entries(result.items)) cache.set(direction + ':' + id, value);
    if (result.error) stopped = result.error;
  } catch (e) {
    stopped = e instanceof Error ? e.message : '翻译暂时不可用';
  }
  for (const item of batch) item.resolve(cache.get(direction + ':' + item.id));
  running = false;
  if (stopped) {for (const item of queue) item.resolve(undefined); queue = [];}
  else if (queue.length) void flush();
}
