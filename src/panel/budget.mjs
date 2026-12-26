// Estimate the full wire payload, including tool schemas and tool arguments.
// This is a local sizing heuristic, not the provider's billing tokenizer.
function estimatePart(value) {
  let vision = 0;
  const text = JSON.stringify(value, (_, v) => {
    if (v && typeof v === 'object' &&
        (v.type === 'image_url' || v.type === 'input_image') &&
        (v.image_url != null || v.file_id != null)) {
      const detail = v.detail ?? v.image_url?.detail;
      vision += detail === 'low' ? 128 : 1536;
      return '[image]';
    }
    if (typeof v === 'string' && /^data:image\//i.test(v)) {
      vision += 1536;
      return '[image]';
    }
    return v;
  });
  let count = 0;
  for (const c of text) {
    const cp = c.codePointAt(0);
    if (cp >= 0x10000) count += 2;
    else if (cp >= 0x80) count += 1.3;
    else if (/[a-zA-Z0-9 \t]/.test(c)) count += 0.3;
    else count += 0.75;
  }
  return Math.ceil(count) + vision;
}

/**
 * Drop only a prefix of whole user turns. "omitted" counts turns, not messages.
 * Instructions anywhere in the history and material before the first user
 * message remain pinned. Never split a tool call from its result.
 */
export function budgetChat(chat, limit) {
  if (!Array.isArray(chat?.messages)) throw new TypeError('缺少有效的对话消息列表。');
  if (!Number.isFinite(limit) || limit <= 0)
    throw Object.assign(new Error('输入上下文预算必须是正数。'), {code: 'WB_CONTEXT_LIMIT'});
  const {messages, ...meta} = chat;
  let estimate = 4 + estimatePart(meta);
  const costs = [], turns = [], calls = new Map();
  const protectedCuts = new Map();
  for (const message of messages) {
    if (message.role === 'user') costs.push(0);
    const pinned = message.role === 'system' || message.role === 'developer';
    const turn = pinned ? -1 : costs.length - 1;
    turns.push(turn);
    const n = 4 + estimatePart(message);
    estimate += n;
    if (turn >= 0) costs[turn] += n;

    // Some clients insert another user message while tools are running.
    // Block every cut between a call and its result in that case.
    for (const call of message.tool_calls ?? []) {
      if (call.id != null) calls.set(call.id, turn);
    }
    if (message.role === 'tool' && calls.has(message.tool_call_id)) {
      const from = calls.get(message.tool_call_id);
      if (from < turn) {
        const start = Math.max(0, from);
        const end = from < 0 ? Infinity : turn;
        protectedCuts.set(start, Math.max(protectedCuts.get(start) ?? 0, end));
      }
    }
  }
  let omitted = 0, blockedThrough = -1;
  while (estimate > limit || omitted <= blockedThrough) {
    if (omitted >= costs.length - 1) {
      throw Object.assign(
        new Error('保留系统指令、工具定义和最新一轮完整消息后仍超过输入预算。请增大上下文窗口或缩短本轮输入。'),
        {code: 'WB_CONTEXT_LIMIT'}
      );
    }
    blockedThrough = Math.max(blockedThrough, protectedCuts.get(omitted) ?? 0);
    estimate -= costs[omitted++];
  }
  const kept = messages.filter((_, i) => turns[i] < 0 || turns[i] >= omitted);
  return {chat: {...meta, messages: kept}, omitted, estimate};
}
