# nowplaying.ps1 - read the Windows System Media Transport Controls (SMTC) session.
#
# Why PowerShell and not a Node addon: SMTC lives behind WinRT, and this plugin
# wants zero native dependencies. Windows PowerShell 5.1 ships with every
# Windows 10/11 install and can project the WinRT types through
# System.Runtime.WindowsRuntime, so the whole bridge is one script.
#
# Two modes:
#   nowplaying.ps1          one JSON line on stdout, then exit (used as a fallback)
#   nowplaying.ps1 -Serve   read one line from stdin per query and answer with
#                           one JSON line on stdout, so the Harness does not pay
#                           a PowerShell startup for every poll.
#
# Keep this file ASCII-only: Windows PowerShell reads .ps1 as ANSI unless the
# file has a UTF-8 BOM, and non-ASCII literals would then be mangled. Track
# titles still arrive as real Unicode from WinRT and are written as UTF-8.

param([switch]$Serve)

$ErrorActionPreference = 'Stop'

# Open stdout as UTF-8 explicitly. Setting [Console]::OutputEncoding is not
# enough when the host redirects the stream (PowerShell 5.1 keeps the encoding
# it captured at startup), so the serve mode writes through its own writer.
$utf8 = New-Object System.Text.UTF8Encoding($false)
$writer = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$writer.AutoFlush = $true

Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null

$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and
    $_.IsGenericMethod -and
    $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]
if ($null -eq $asTask) { throw 'AsTask(IAsyncOperation<T>) not found' }

function Await($operation, $type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
  $task.Wait()
  return $task.Result
}

$managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]
$propsType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType=WindowsRuntime]

function Get-PlaybackName($status) {
  switch ([int]$status) {
    0 { 'closed' }
    1 { 'opened' }
    2 { 'changing' }
    3 { 'stopped' }
    4 { 'playing' }
    5 { 'paused' }
    default { 'unknown' }
  }
}

function Get-NowPlaying {
  $manager = Await ($managerType::RequestAsync()) $managerType
  if ($null -eq $manager) { return [ordered]@{ available = $true; playing = $false; sessionCount = 0 } }

  $sessions = @($manager.GetSessions())
  $current = $manager.GetCurrentSession()
  $session = $current
  # A browser tab or player can leave a paused session current while another
  # app is actually playing; prefer whichever reports PlaybackStatus = 4.
  foreach ($candidate in $sessions) {
    if ($null -eq $candidate) { continue }
    if ([int]$candidate.GetPlaybackInfo().PlaybackStatus -eq 4) { $session = $candidate; break }
  }
  if ($null -eq $session) {
    if ($sessions.Count -gt 0) { $session = $sessions[0] }
    else { return [ordered]@{ available = $true; playing = $false; sessionCount = 0 } }
  }

  $props = Await ($session.TryGetMediaPropertiesAsync()) $propsType
  $timeline = $session.GetTimelineProperties()
  $info = $session.GetPlaybackInfo()
  $status = [int]$info.PlaybackStatus

  $position = [int64]$timeline.Position.TotalMilliseconds
  $duration = [int64]$timeline.EndTime.TotalMilliseconds
  if ($status -eq 4) {
    # Players update the timeline sparsely; extrapolate from LastUpdatedTime so
    # the agent sees a plausible "2:31" instead of whatever it was at pause.
    $drift = ([DateTimeOffset]::Now - $timeline.LastUpdatedTime).TotalMilliseconds
    if ($drift -gt 0) { $position = $position + [int64]$drift }
    if ($duration -gt 0 -and $position -gt $duration) { $position = $duration }
  }
  if ($position -lt 0) { $position = 0 }

  return [ordered]@{
    available  = $true
    playing    = ($status -eq 4)
    status     = (Get-PlaybackName $status)
    title      = [string]$props.Title
    artist     = [string]$props.Artist
    album      = [string]$props.AlbumTitle
    app        = [string]$session.SourceAppUserModelId
    positionMs = $position
    durationMs = $duration
    sessionCount = $sessions.Count
  }
}

function Write-Answer($value) {
  $writer.WriteLine(($value | ConvertTo-Json -Compress -Depth 4))
}

function Write-Failure($reason, $detail) {
  Write-Answer ([ordered]@{ available = $false; reason = $reason; detail = [string]$detail })
}

if ($Serve) {
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if ($line.Trim() -eq '') { continue }
    try { Write-Answer (Get-NowPlaying) }
    catch { Write-Failure 'smtc-error' $_.Exception.Message }
  }
} else {
  try { Write-Answer (Get-NowPlaying) }
  catch { Write-Failure 'smtc-error' $_.Exception.Message }
}
