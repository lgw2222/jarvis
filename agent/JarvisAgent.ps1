# Jarvis Agent - lets Jarvis control this Windows PC.
# Installed by Install-Jarvis-Agent.cmd from the Jarvis dashboard. Runs hidden when you log in.
# It only talks OUT to your Jarvis hub on your home network (no ports opened on this PC).

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Cfg = Get-Content (Join-Path $Dir 'config.json') -Raw | ConvertFrom-Json
$Hub = ($Cfg.hub).TrimEnd('/')
$Key = $Cfg.key
$Id = $env:COMPUTERNAME.ToLower()
$LogFile = Join-Path $Dir 'agent.log'

# one copy at a time
$created = $false
$Mutex = New-Object System.Threading.Mutex($true, 'Local\JarvisAgent', [ref]$created)
if (-not $created) { exit }

function Log($msg) {
  try {
    if ((Test-Path $LogFile) -and (Get-Item $LogFile).Length -gt 512KB) { Remove-Item $LogFile -Force }
    Add-Content -Path $LogFile -Value ("{0}  {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg)
  } catch {}
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class JarvisWin {
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool LockWorkStation();
  public static void Key(byte vk) { keybd_event(vk, 0, 0, UIntPtr.Zero); keybd_event(vk, 0, 2, UIntPtr.Zero); }
}
"@

function Send-Json($path, $obj) {
  $body = [System.Text.Encoding]::UTF8.GetBytes(($obj | ConvertTo-Json -Compress -Depth 6))
  Invoke-RestMethod -Uri "$Hub$path" -Method Post -ContentType 'application/json; charset=utf-8' -Body $body -TimeoutSec 15
}

function Get-Info {
  $info = @{}
  try {
    $os = Get-CimInstance Win32_OperatingSystem
    $info.uptimeHours = [math]::Round(((Get-Date) - $os.LastBootUpTime).TotalHours, 1)
    $info.ram = [math]::Round(100 * (1 - $os.FreePhysicalMemory / $os.TotalVisibleMemorySize))
    $info.os = $os.Caption
  } catch {}
  try { $info.cpu = [math]::Round((Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average) } catch {}
  try {
    $cfgs = Get-CimInstance Win32_NetworkAdapterConfiguration -Filter 'IPEnabled = True' | Where-Object { $_.DefaultIPGateway -and $_.MACAddress }
    $nic = $cfgs | Where-Object { $_.IPAddress -match '^192\.168\.' } | Select-Object -First 1
    if (-not $nic) { $nic = $cfgs | Select-Object -First 1 }
    if ($nic) { $info.mac = $nic.MACAddress; $info.ip = ($nic.IPAddress | Where-Object { $_ -match '^\d+\.\d+\.\d+\.\d+$' } | Select-Object -First 1) }
  } catch {}
  try { $info.apps = @(Get-Process | Where-Object { $_.MainWindowTitle } | Select-Object -ExpandProperty ProcessName -Unique) } catch {}
  return $info
}

function Clean($s) { return (($s -replace '[^a-zA-Z0-9 +]', ' ') -replace '\s+', ' ').Trim().ToLower() }

$Aliases = @{
  'chrome' = 'google chrome'; 'edge' = 'microsoft edge'; 'xbox' = 'xbox'; 'cod' = 'call of duty'; 'call of duty' = 'call of duty';
  'obs' = 'obs studio'; 'file explorer' = 'file explorer'; 'explorer' = 'file explorer'; 'files' = 'file explorer'; 'settings' = 'settings';
  'task manager' = 'task manager'; 'calculator' = 'calculator'; 'notepad' = 'notepad'; 'vs code' = 'visual studio code'; 'vscode' = 'visual studio code'
}
$Builtin = @{ 'task manager' = 'taskmgr.exe'; 'notepad' = 'notepad.exe'; 'calculator' = 'calc.exe'; 'file explorer' = 'explorer.exe'; 'settings' = 'ms-settings:'; 'command prompt' = 'cmd.exe' }

function Open-Thing($name, $url, $label) {
  if ($url -and -not $name) { Start-Process $url; return @{ ok = $true; say = "Opened $(if ($label) { $label } else { $url })." } }
  $q = Clean $name
  if ($Aliases.ContainsKey($q)) { $q = $Aliases[$q] }
  if ($Builtin.ContainsKey($q)) { Start-Process $Builtin[$q]; return @{ ok = $true; say = "Opened $q." } }
  # 1) Start menu apps (desktop and Store apps)
  $apps = @()
  try { $apps = @(Get-StartApps) } catch {}
  $hit = $null
  if ($apps.Count) {
    $scored = foreach ($a in $apps) {
      $n = Clean $a.Name
      if ($n -match 'uninstall|readme|help|manual|website') { continue }
      $score = 0
      if ($n -eq $q) { $score = 100 } elseif ($n.StartsWith($q)) { $score = 80 } elseif ($n -match "\b$([regex]::Escape($q))\b") { $score = 60 } elseif ($n.Contains($q)) { $score = 40 }
      elseif ($q.Contains($n) -and $n.Length -gt 3) { $score = 30 }
      if ($score) { [pscustomobject]@{ a = $a; s = $score - $n.Length / 100 } }
    }
    $hit = $scored | Sort-Object s -Descending | Select-Object -First 1
  }
  if ($hit) {
    Start-Process "shell:AppsFolder\$($hit.a.AppID)"
    return @{ ok = $true; say = "Opened $($hit.a.Name)." }
  }
  # 2) shortcuts on the desktop / start menu folders
  $dirs = @("$env:ProgramData\Microsoft\Windows\Start Menu\Programs", "$env:APPDATA\Microsoft\Windows\Start Menu\Programs", [Environment]::GetFolderPath('Desktop'), "$env:PUBLIC\Desktop") | Where-Object { Test-Path $_ }
  $lnk = Get-ChildItem -Path $dirs -Recurse -Include *.lnk, *.url -ErrorAction SilentlyContinue |
    Where-Object { (Clean $_.BaseName).Contains($q) -and (Clean $_.BaseName) -notmatch 'uninstall' } |
    Sort-Object { (Clean $_.BaseName).Length } | Select-Object -First 1
  if ($lnk) { Start-Process $lnk.FullName; return @{ ok = $true; say = "Opened $($lnk.BaseName)." } }
  # 3) a website Jarvis knows, or a program on the PATH
  if ($url) { Start-Process $url; return @{ ok = $true; say = "Opened $name in the browser." } }
  try { Start-Process ($q -replace ' ', '') -ErrorAction Stop; return @{ ok = $true; say = "Opened $q." } } catch {}
  return @{ ok = $false; say = "I couldn't find an app called $name on the $($env:COMPUTERNAME)." }
}

function Close-Thing($name, $force) {
  $q = Clean $name
  if ($Aliases.ContainsKey($q)) { $q = $Aliases[$q] }
  $flat = $q -replace ' ', ''
  $skip = 'explorer|powershell|svchost|csrss|winlogon|dwm|system|wininit|lsass|services|node|jarvis'
  $procs = @(Get-Process | Where-Object { $_.MainWindowTitle -and $_.ProcessName -notmatch "^($skip)$" -and (
      ($_.ProcessName.ToLower() -replace '[^a-z0-9]', '').Contains($flat) -or
      ($_.MainWindowTitle.ToLower()).Contains($q) -or
      ($_.Description -and $_.Description.ToLower().Contains($q))) })
  if (-not $procs.Count) { return @{ ok = $false; say = "Nothing called $name is open." } }
  $names = ($procs | Select-Object -ExpandProperty ProcessName -Unique) -join ', '
  foreach ($p in $procs) { try { [void]$p.CloseMainWindow() } catch {} }
  if ($force) {
    Start-Sleep -Seconds 3
    foreach ($p in $procs) { try { if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force } } catch {} }
  }
  return @{ ok = $true; say = "Closed $names." }
}

function Set-Volume($level) {
  $level = [math]::Max(0, [math]::Min(100, [int]$level))
  for ($i = 0; $i -lt 50; $i++) { [JarvisWin]::Key(0xAE) }
  for ($i = 0; $i -lt [math]::Round($level / 2); $i++) { [JarvisWin]::Key(0xAF) }
  return @{ ok = $true; say = "Volume $level on the $($env:COMPUTERNAME)." }
}

function Run-Job($job) {
  $a = $job.args
  switch ($job.action) {
    'lock'        { [void][JarvisWin]::LockWorkStation(); return @{ ok = $true; say = "Locked." } }
    'monitorsoff' { [void][JarvisWin]::PostMessage([IntPtr]0xFFFF, 0x0112, [IntPtr]0xF170, [IntPtr]2); return @{ ok = $true; say = "Monitors off." } }
    'monitorson'  { [JarvisWin]::mouse_event(1, 1, 0, 0, [UIntPtr]::Zero); [JarvisWin]::mouse_event(1, -1, 0, 0, [UIntPtr]::Zero); [JarvisWin]::Key(0x10); return @{ ok = $true; say = "Monitors on." } }
    'sleep'       { Start-Process powershell.exe -WindowStyle Hidden -ArgumentList '-NoProfile', '-Command', 'Start-Sleep -Seconds 3; Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState(''Suspend'', $false, $false)'; return @{ ok = $true; say = "Going to sleep." } }
    'restart'     { shutdown.exe /r /t 15 /c "Jarvis is restarting this PC. Say cancel the restart to stop it." | Out-Null; return @{ ok = $true; say = "Restarting in 15 seconds." } }
    'shutdown'    { shutdown.exe /s /t 15 /c "Jarvis is shutting down this PC. Say cancel the shutdown to stop it." | Out-Null; return @{ ok = $true; say = "Shutting down in 15 seconds." } }
    'cancel'      { shutdown.exe /a 2>$null | Out-Null; return @{ ok = $true; say = "Cancelled." } }
    'volup'       { $n = if ($a.steps) { [int]$a.steps } else { 5 }; for ($i = 0; $i -lt $n; $i++) { [JarvisWin]::Key(0xAF) }; return @{ ok = $true; say = "Louder." } }
    'voldown'     { $n = if ($a.steps) { [int]$a.steps } else { 5 }; for ($i = 0; $i -lt $n; $i++) { [JarvisWin]::Key(0xAE) }; return @{ ok = $true; say = "Quieter." } }
    'mute'        { [JarvisWin]::Key(0xAD); return @{ ok = $true; say = "Toggled mute." } }
    'setvolume'   { return Set-Volume $a.level }
    'playpause'   { [JarvisWin]::Key(0xB3); return @{ ok = $true; say = "Play/pause." } }
    'next'        { [JarvisWin]::Key(0xB0); return @{ ok = $true; say = "Next." } }
    'prev'        { [JarvisWin]::Key(0xB1); return @{ ok = $true; say = "Previous." } }
    'open'        { return Open-Thing $a.name $a.url $a.label }
    'close'       { return Close-Thing $a.name ([bool]$a.force) }
    'apps'        {
      $hidden = '^(ApplicationFrameHost|TextInputHost|ShellExperienceHost|StartMenuExperienceHost|SearchHost|SearchApp|LockApp|SystemSettings|ShellHost|WidgetBoard|Widgets|CrossDeviceResume|PhoneExperienceHost|NVIDIA Share|SecurityHealthSystray|RazerAppEngine|steamwebhelper|msedgewebview2|powershell|conhost)$'
      $list = @(Get-Process | Where-Object { $_.MainWindowTitle -and $_.ProcessName -notmatch $hidden } | ForEach-Object { if ($_.Description) { $_.Description } else { $_.ProcessName } } | Select-Object -Unique)
      if (-not $list.Count) { return @{ ok = $true; say = "Nothing is open."; data = @() } }
      return @{ ok = $true; say = "Open: " + ($list -join ', ') + "."; data = $list }
    }
    'run'         {
      Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', $a.cmd -WindowStyle Minimized
      return @{ ok = $true; say = "Started it." }
    }
    default       { return @{ ok = $false; say = "This agent doesn't know how to $($job.action). Update it from the Jarvis dashboard." } }
  }
}

$ScriptPath = $MyInvocation.MyCommand.Path
$MyHash = ((Get-FileHash -Algorithm SHA1 -Path $ScriptPath).Hash).ToLower().Substring(0, 12)
Log "Agent started ($MyHash), hub $Hub"
$nextHello = Get-Date
while ($true) {
  try {
    if ((Get-Date) -ge $nextHello) {
      $r = Send-Json '/api/agent/hello' @{ key = $Key; id = $Id; host = $env:COMPUTERNAME; user = $env:USERNAME; info = (Get-Info) }
      $nextHello = (Get-Date).AddSeconds(50)
      $tried = Join-Path $Dir 'update-tried.txt'
      $lastTry = if (Test-Path $tried) { (Get-Content $tried -Raw).Trim() } else { '' }
      if ($r.agentVersion -and $r.agentVersion -ne $MyHash -and $r.agentVersion -ne $lastTry) {
        Set-Content -Path $tried -Value $r.agentVersion
        Log "Updating agent to $($r.agentVersion)"
        $tmp = Join-Path $Dir 'JarvisAgent.new.ps1'
        Invoke-WebRequest -UseBasicParsing "$Hub/agent/JarvisAgent.ps1" -OutFile $tmp
        if ((Get-Item $tmp).Length -gt 1000) {
          Move-Item -Force $tmp $ScriptPath
          $Mutex.ReleaseMutex()
          Start-Process wscript.exe -ArgumentList ('"' + (Join-Path $Dir 'start.vbs') + '"')
          exit
        }
      }
    }
    $job = Invoke-RestMethod -Uri "$Hub/api/agent/poll?id=$Id&key=$Key" -TimeoutSec 40
    if ($job -and $job.id) {
      Log "Job $($job.action)"
      $res = $null
      try { $res = Run-Job $job } catch { $res = @{ ok = $false; say = "Error: $($_.Exception.Message)" } }
      if (-not $res) { $res = @{ ok = $true; say = 'Done.' } }
      Send-Json '/api/agent/result' @{ key = $Key; jobId = $job.id; ok = $res.ok; say = $res.say; data = $res.data } | Out-Null
    }
  } catch {
    Log "Hub not reachable: $($_.Exception.Message)"
    Start-Sleep -Seconds 10
  }
}
