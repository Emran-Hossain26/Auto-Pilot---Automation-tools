// TaskPilot — desktop notification (Windows balloon/toast via PowerShell, zero-dependency)
import { execFile } from 'node:child_process';

const PS_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$n = New-Object System.Windows.Forms.NotifyIcon
$n.Icon = [System.Drawing.SystemIcons]::Information
$n.Visible = $true
$n.ShowBalloonTip(6000, '__TITLE__', '__BODY__', [System.Windows.Forms.ToolTipIcon]::Info)
Start-Sleep -Seconds 7
$n.Dispose()
`;

/** Best-effort desktop notification. Resolves true on success, false on any failure (never throws). */
export function notifyDesktop(title, message) {
  if (process.platform !== 'win32') return Promise.resolve(false);
  const script = PS_SCRIPT
    .replace('__TITLE__', String(title).replace(/'/g, "''"))
    .replace('__BODY__', String(message).replace(/'/g, "''"));
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: 15000, windowsHide: true },
      (err) => resolve(!err));
  });
}
