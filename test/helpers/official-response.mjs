// Synthetic SSE only. Does not contact a provider or establish any allowance.
export function officialResponse({ text, calls = [], id = 'synthetic-response' }) {
  const output = [], events = [{ type: 'response.created', response: { id, status: 'in_progress', output: [] } }];
  for (const [index, call] of calls.entries()) {
    const item = { type: 'function_call', id: `fc_synthetic_${index}`, call_id: `call_synthetic_${index}`,
      name: call.name, arguments: JSON.stringify(call.arguments), status: 'completed' };
    output.push(item);
    events.push({ type: 'response.output_item.added', output_index: index, item: { ...item, arguments: '', status: 'in_progress' } },
      { type: 'response.function_call_arguments.delta', output_index: index, item_id: item.id, delta: item.arguments },
      { type: 'response.function_call_arguments.done', output_index: index, item_id: item.id, arguments: item.arguments },
      { type: 'response.output_item.done', output_index: index, item });
  }
  if (text !== undefined) {
    const index = output.length, item = { type: 'message', id: `msg_synthetic_${index}`, role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }] };
    output.push(item);
    events.push({ type: 'response.output_item.added', output_index: index, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.content_part.added', output_index: index, content_index: 0, item_id: item.id, part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_text.delta', output_index: index, content_index: 0, item_id: item.id, delta: text },
      { type: 'response.output_text.done', output_index: index, content_index: 0, item_id: item.id, text },
      { type: 'response.output_item.done', output_index: index, item });
  }
  events.push({ type: 'response.completed', response: { id, status: 'completed', output, service_tier: 'default',
    usage: { input_tokens: 20, output_tokens: 20, total_tokens: 40, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}
