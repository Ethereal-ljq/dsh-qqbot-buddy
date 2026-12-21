// 连接内的短期执行记录。图片本身只存在原近期图池，结果不能延长图片或授权的寿命。
import { randomUUID } from 'node:crypto';

// 纯进度追问不要检索更早的成功图片，尤其是最近一次任务失败时。
export function asksImageStatus(text) {
  return /(?:画|绘图|改图|生图|生成|出图|草稿|成品|图).{0,10}(?:好了吗|好了没|画好没|画完没|完成了吗|完了吗|完了没|成功了?吗|失败|进度|状态|取消了?吗|发了[吗没]|发出来了?吗|发出去了?吗|没收到|没出|没发)|(?:为什么|怎么|还|没).{0,8}(?:出图|收到图|发图|画好|生成完)/u.test(text);
}
const statusQuery = /(?:图|画|绘图|改图|生图|生成|草稿|成品).{0,12}(?:好了|完了|成功|失败|结果|状态|取消|发了|发出|收到|没收|没出|没发|怎样|怎么样|哪[里儿]|了吗|了没)|(?:刚才|刚刚|刚|上次|之前|上一轮).{0,8}(?:出图|画的|生成的|那张图)|(?:怎么|为什么|还|没).{0,8}(?:出图|收到图|发图|画好|生成完)/u;
export function wantsImageResult(text, files = []) {
  return files.length ? files.some(f => f.taskId) : asksImageStatus(text) || statusQuery.test(text);
}

const labels = {
  pending_confirmation:'等待确认，尚未提交', running:'正在处理', cancelled:'已取消，未提交',
  expired:'确认已失效，未提交', succeeded:'全部生成并送达', partial:'部分送达',
  failed:'未完成', unknown:'结果未知，不自动重试',
};
const generation = { pending:'未提交', submitted:'已提交', failed:'生成失败', unknown:'生成结果未知', succeeded:'已生成' };
const delivery = { pending:'未发送', sent:'已送达', failed:'发送失败', unknown:'送达未知' };

export function createImageResults(now = Date.now, capacity = 128) {
  const tasks = new Map();
  function prune() {
    const at = now();
    for (const [key, task] of tasks) {
      if (task.until <= at || !task.agent.deref()) tasks.delete(key);
    }
  }
  function publish(job) {
    prune();
    const taskId = job.task?.taskId ?? randomUUID();
    tasks.delete(taskId);
    if (tasks.size >= capacity) tasks.delete(tasks.keys().next().value);
    const task = {
      taskId, version:(job.task?.version ?? 0) + 1, status:'pending_confirmation',
      agent:new WeakRef(job.agent), peer:job.peer, sender:job.sender, profile:job.profileId,
      epoch:job.epoch, revision:job.policyRevision, sourceId:job.sourceId, receipts:job.replyIds,
      until:job.expires + 300_000, expires:job.expires, action:job.name,
      images:job.prompts.map((_, i) => ({ordinal:i+1, generation:'pending', delivery:'pending'})),
    };
    tasks.set(taskId, task);
    return task;
  }
  function close(task, status) {
    if (!task || tasks.get(task.taskId) !== task) return;
    if (task.status === 'pending_confirmation') {
      if (!['expired','cancelled','running'].includes(status)) return;
      task.status = status;
    } else if (task.status === 'running' && !status) {
      for (const image of task.images) if (image.generation === 'submitted') image.generation = 'unknown';
      const sent = task.images.filter(i => i.delivery === 'sent').length;
      task.status = sent === task.images.length ? 'succeeded'
        : task.images.some(i => i.generation === 'unknown' || i.delivery === 'unknown') ? 'unknown'
        : sent ? 'partial' : 'failed';
    } else return;
    task.until = now() + (task.status === 'running' ? 15 : 5) * 60_000;
  }

  // 只投影固定词表。明确引用优先，不能把同群另一人的任务状态或操作标识带进模型。
  function describe({ peer, senderId, agent, scope, files = [], text, quote, permits }) {
    prune();
    const owner = task => task.peer === peer && task.agent.deref() === agent &&
      task.profile === scope.profile && task.epoch === scope.epoch && task.revision === scope.revision;
    const selected = files.flatMap((f,i) => {
      if (!f.taskId || !f.available?.()) return [];
      const task = tasks.get(f.taskId);
      if (!task || !owner(task) || task.version !== f.taskVersion || task.images[f.ordinal-1]?.delivery !== 'sent' ||
          (task.sender !== senderId && scope.recentScope !== 'peer')) return [];
      return ['本轮编号'+(i+1)+'为已送达的第'+f.ordinal+'张成品'];
    });
    if (selected.length) return selected.join('。') + (selected.length>1 ? '。若指代不明，先询问编号。' : '。');
    if (files.length || !wantsImageResult(text)) return '';
    const eligible = [...tasks.values()].filter(t => owner(t) && t.sender === senderId && (!quote || t.receipts.has(quote) || t.sourceId === quote));
    if (quote && eligible.length !== 1) return '';
    const task = eligible.at(-1);
    if (!task || !permits(task.action)) return '';
    if (task.status === 'pending_confirmation' && task.expires <= now()) close(task,'expired');
    return (quote ? '引用的绘图任务' : '当前发言人最近的绘图任务')+'，草稿第'+task.version+'版，'+labels[task.status]+'。' +
      task.images.map(i => '第'+i.ordinal+'张'+generation[i.generation]+'、'+delivery[i.delivery]).join('。')+'。';
  }
  return { publish, close, describe, clear:()=>tasks.clear() };
}
