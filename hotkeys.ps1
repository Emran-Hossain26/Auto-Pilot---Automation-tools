# TaskPilot — গ্লোবাল হটকি লিসনার
# Ctrl+Alt+T → ক্লিপবোর্ড থেকে নতুন টাস্ক
# Ctrl+Alt+A → ক্লিপবোর্ড থেকে আর্কিটেক্টের রিপ্লাই (ম্যানুয়াল মোডের ফিরতি পথ)
#
# চালানো:  powershell -ExecutionPolicy Bypass -File hotkeys.ps1
# (TaskPilot ড্যাশবোর্ড সার্ভার আগে চালু থাকতে হবে: node server.mjs)
# বন্ধ করতে: এই উইন্ডোতে Ctrl+C অথবা উইন্ডো বন্ধ করা

param([string]$SendTo = '')   # optional: bridge endpoint id for Ctrl+Alt+S (clipboard → that endpoint)

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class TaskPilotHotkeys {
    [DllImport("user32.dll")] public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
    [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
    [DllImport("user32.dll")] public static extern int GetMessage(out MSG msg, IntPtr hWnd, uint min, uint max);
    public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public int ptX; public int ptY; }
}
"@

$serverPort = 7860
$MOD_CONTROL_ALT = 0x2 -bor 0x1   # Ctrl + Alt
$VK_T = 0x54
$VK_A = 0x41
$VK_S = 0x53
$WM_HOTKEY = 0x0312

[TaskPilotHotkeys]::RegisterHotKey([IntPtr]::Zero, 1, $MOD_CONTROL_ALT, $VK_T) | Out-Null
[TaskPilotHotkeys]::RegisterHotKey([IntPtr]::Zero, 2, $MOD_CONTROL_ALT, $VK_A) | Out-Null
if ($SendTo) { [TaskPilotHotkeys]::RegisterHotKey([IntPtr]::Zero, 3, $MOD_CONTROL_ALT, $VK_S) | Out-Null }

Write-Host ""
Write-Host "TaskPilot hotkeys active:" -ForegroundColor Green
Write-Host "  Ctrl+Alt+T  → new task from clipboard"
Write-Host "  Ctrl+Alt+A  → process architect reply from clipboard"
if ($SendTo) { Write-Host "  Ctrl+Alt+S  → send clipboard to bridge endpoint '$SendTo'" }
Write-Host "  (requires the dashboard: http://127.0.0.1:$serverPort)"
Write-Host "  To stop: Ctrl+C"
Write-Host ""

function Send-Capture {
    param([string]$Source)
    try {
        $text = Get-Clipboard -Raw
        if (-not $text) { Write-Host "[$(Get-Date -Format HH:mm:ss)] Clipboard is empty — select text and press Ctrl+C first" -ForegroundColor Yellow; return }
        $json = @{ source = $Source; text = $text } | ConvertTo-Json
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
        $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$serverPort/api/capture" -Method Post -ContentType 'application/json; charset=utf-8' -Body $bytes -TimeoutSec 20
        if ($resp.ok) {
            if ($Source -eq 'architect') {
                Write-Host "[$(Get-Date -Format HH:mm:ss)] Architect reply processed ✓" -ForegroundColor Green
            } else {
                Write-Host "[$(Get-Date -Format HH:mm:ss)] Task created: $($resp.task.id) → $($resp.task.app)" -ForegroundColor Green
            }
        }
    } catch {
        Write-Host "[$(Get-Date -Format HH:mm:ss)] Error: $($_.Exception.Message)" -ForegroundColor Red
        Write-Host "  (check that the dashboard is running: node server.mjs)" -ForegroundColor DarkGray
    }
}

function Send-Bridge {
    param([string]$To)
    try {
        $text = Get-Clipboard -Raw
        if (-not $text) { Write-Host "[$(Get-Date -Format HH:mm:ss)] Clipboard is empty — copy some text first" -ForegroundColor Yellow; return }
        $json = @{ to = $To; text = $text; from = 'hotkey' } | ConvertTo-Json
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
        $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$serverPort/api/bridge/send" -Method Post -ContentType 'application/json; charset=utf-8' -Body $bytes -TimeoutSec 20
        if ($resp.ok) { Write-Host "[$(Get-Date -Format HH:mm:ss)] Bridge: $($resp.command.id) → $To ✓" -ForegroundColor Green }
    } catch {
        Write-Host "[$(Get-Date -Format HH:mm:ss)] Bridge error: $($_.Exception.Message)" -ForegroundColor Red
    }
}

try {
    $msg = New-Object 'TaskPilotHotkeys+MSG'
    while ([TaskPilotHotkeys]::GetMessage([ref]$msg, [IntPtr]::Zero, 0, 0) -gt 0) {
        if ($msg.message -eq $WM_HOTKEY) {
            switch ($msg.wParam.ToInt32()) {
                1 { Send-Capture 'user' }
                2 { Send-Capture 'architect' }
                3 { Send-Bridge $SendTo }
            }
        }
    }
} finally {
    [TaskPilotHotkeys]::UnregisterHotKey([IntPtr]::Zero, 1) | Out-Null
    [TaskPilotHotkeys]::UnregisterHotKey([IntPtr]::Zero, 2) | Out-Null
    [TaskPilotHotkeys]::UnregisterHotKey([IntPtr]::Zero, 3) | Out-Null
}
