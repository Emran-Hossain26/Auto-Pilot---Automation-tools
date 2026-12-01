// Relay — global event bus (drives SSE logs and system alerts)
import { EventEmitter } from 'node:events';

export const bus = new EventEmitter();
bus.setMaxListeners(50);

export function emitEvent(taskId, type, payload = {}) {
  const event = {
    taskId: taskId || null,
    type,                 // state_changed | turn_logged | system_alert | report_received | ...
    payload,
    ts: new Date().toISOString(),
  };
  bus.emit('event', event);
  return event;
}
