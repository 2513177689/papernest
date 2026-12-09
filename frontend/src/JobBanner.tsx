import {useEffect, useState} from 'react';
import {LoaderCircle} from 'lucide-react';

type Job = {message: string; created: string; status: string};

const elapsed = (seconds: number) => seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;

/** 后台更新论文时的提示：说清楚在做哪一步、用了多久、完成后会自动刷新，不再只是一行小字 */
export default function JobBanner({job, open}: {job: Job; open: () => void}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer);}, []);
  const seconds = Math.max(0, Math.round((now - Date.parse(job.created)) / 1000)) || 0;
  const count = job.message.match(/(\d+)\s*\/\s*(\d+)/);
  const percent = count ? Math.min(100, Math.round(Number(count[1]) / Math.max(1, Number(count[2])) * 100)) : null;
  const stage = job.status === 'queued' ? '排队中'
    : /翻译|推荐理由|精筛/.test(job.message) ? '第 2 步 · 整理并翻译'
    : '第 1 步 · 从论文来源获取';
  return <div className="job-banner" role="status" aria-live="polite">
    <span className="job-banner-icon"><LoaderCircle size={20} className="spin"/></span>
    <div className="job-banner-text">
      <strong>正在更新今天的论文 · {stage}</strong>
      <span>{job.message} · 已用 {elapsed(seconds)}。完成后列表会自动刷新，可以先去看别的。</span>
      <div className={'job-progress' + (percent === null ? ' indeterminate' : '')}><i style={percent === null ? undefined : {width: percent + '%'}}/></div>
    </div>
    <button type="button" onClick={open}>查看进度</button>
  </div>;
}
