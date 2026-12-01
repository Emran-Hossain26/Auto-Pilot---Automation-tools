// TaskPilot — event bus: real-time execution events for SSE logs + UI
import { EventEmitter } from 'node:events';

export const bus = new EventEmitter();
bus.setMaxListeners(100);

export function emitTaskEvent(taskId, type, data = {}) {
  const event = { taskId, type, data, ts: new Date().toISOString() };
  bus.emit('task-event', event);
  return event;
}
