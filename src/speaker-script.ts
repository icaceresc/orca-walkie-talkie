// The Windows PowerShell 5.1 helper src/speaker.ts starts (passed with -EncodedCommand).
// Commands, one per line on stdin (text and paths are base64 UTF-8):
//   play <id> <volume 0-100> <b64 path>   plays an MP3 with PresentationCore MediaPlayer
//   say <id> <lang> <rate -10..10> <volume 0-100> <b64 text>   System.Speech, a voice of that language
//   stop                                   ends what is playing or speaking
//   voices <id>                            lists installed System.Speech voices
// Answers, one JSON object per line on stdout: {"id":..,"event":"ready"|"voice"|"done"|"error",...}.
// It exits when stdin closes.
export const SPEAKER_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase
Add-Type -AssemblyName System.Speech

$script:player = $null
$script:synth = $null
$script:active = $null

function Send-Line($obj) {
  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
}

# MediaPlayer works through this thread's dispatcher: let it run queued work.
function Invoke-Pump {
  $frame = New-Object System.Windows.Threading.DispatcherFrame
  $done = { $frame.Continue = $false }.GetNewClosure()
  [void][System.Windows.Threading.Dispatcher]::CurrentDispatcher.BeginInvoke([System.Windows.Threading.DispatcherPriority]::Background, [Action]$done)
  [void][System.Windows.Threading.Dispatcher]::PushFrame($frame)
}

function From-B64([string]$s) { $utf8.GetString([Convert]::FromBase64String($s)) }

function Close-Player {
  if ($script:player) { try { $script:player.Stop(); $script:player.Close() } catch {} ; $script:player = $null }
}

function Finish-Active([bool]$stopped, [string]$failure) {
  if (-not $script:active) { return }
  $id = $script:active.id
  $kind = $script:active.kind
  $script:active = $null
  if ($kind -eq 'play') { Close-Player }
  if ($failure) { Send-Line @{ id = $id; event = 'error'; message = $failure } }
  else { Send-Line @{ id = $id; event = 'done'; stopped = $stopped } }
}

function Stop-All {
  if ($script:active -and $script:active.kind -eq 'say' -and $script:synth) { $script:synth.SpeakAsyncCancelAll() }
  Finish-Active $true $null
}

function Start-Play([string]$id, [int]$volume, [string]$path) {
  Stop-All
  $p = New-Object System.Windows.Media.MediaPlayer
  $p.Volume = [Math]::Max(0, [Math]::Min(100, $volume)) / 100.0
  $p.Open([Uri]$path)
  $p.Play()
  $script:player = $p
  $script:active = @{ id = $id; kind = 'play'; started = [DateTime]::UtcNow; last = -1; still = 0 }
}

function Test-Play {
  $p = $script:player
  $a = $script:active
  $elapsed = ([DateTime]::UtcNow - $a.started).TotalSeconds
  $pos = $p.Position.TotalMilliseconds
  if ($p.NaturalDuration.HasTimeSpan) {
    if ($pos -ge $p.NaturalDuration.TimeSpan.TotalMilliseconds - 30) { Finish-Active $false $null; return }
  }
  # A position that stops moving after playback started also means the end (or a stalled file).
  if ($pos -gt 0 -and $pos -eq $a.last) { $a.still++ } else { $a.still = 0 }
  $a.last = $pos
  if ($a.still -ge 5) { Finish-Active $false $null; return }
  if ($pos -eq 0 -and $elapsed -gt 8) { Finish-Active $false 'the audio did not start' }
}

function Get-Synth {
  if (-not $script:synth) {
    $script:synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
    $script:synth.SetOutputToDefaultAudioDevice()
  }
  $script:synth
}

function Start-Say([string]$id, [string]$lang, [int]$rate, [int]$volume, [string]$text) {
  Stop-All
  $s = Get-Synth
  $match = $s.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.TwoLetterISOLanguageName -eq $lang } | Select-Object -First 1
  $matched = $false
  if ($match) { $s.SelectVoice($match.VoiceInfo.Name); $matched = $true }
  elseif ($script:defaultVoice) { $s.SelectVoice($script:defaultVoice) }
  if (-not $script:defaultVoice) { $script:defaultVoice = $s.Voice.Name }
  $s.Rate = [Math]::Max(-10, [Math]::Min(10, $rate))
  $s.Volume = [Math]::Max(0, [Math]::Min(100, $volume))
  $script:active = @{ id = $id; kind = 'say' }
  Send-Line @{ id = $id; event = 'voice'; voice = $s.Voice.Name; matched = $matched }
  [void]$s.SpeakAsync($text)
}

function Test-Say {
  if ($script:synth.State -eq [System.Speech.Synthesis.SynthesizerState]::Ready) { Finish-Active $false $null }
}

$reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$next = $reader.ReadLineAsync()
Send-Line @{ id = '0'; event = 'ready' }
while ($true) {
  $wait = if ($script:active) { 100 } else { -1 }
  if ($next.Wait($wait)) {
    $line = $next.Result
    if ($null -eq $line) { break }
    $next = $reader.ReadLineAsync()
    $f = $line.Trim().Split(' ')
    try {
      switch ($f[0]) {
        'play' { Start-Play $f[1] ([int]$f[2]) (From-B64 $f[3]) }
        'say' { Start-Say $f[1] $f[2] ([int]$f[3]) ([int]$f[4]) (From-B64 $f[5]) }
        'stop' { Stop-All }
        'voices' {
          $list = @((Get-Synth).GetInstalledVoices() | ForEach-Object { @{ name = $_.VoiceInfo.Name; culture = $_.VoiceInfo.Culture.Name; enabled = $_.Enabled } })
          Send-Line @{ id = $f[1]; event = 'done'; voices = $list }
        }
        default { Send-Line @{ id = $f[1]; event = 'error'; message = "unknown command $($f[0])" } }
      }
    } catch {
      if ($script:active -and $script:active.id -eq $f[1]) { $script:active = $null; Close-Player }
      Send-Line @{ id = $f[1]; event = 'error'; message = $_.Exception.Message }
    }
  }
  if ($script:active) {
    try {
      Invoke-Pump
      if ($script:active.kind -eq 'play') { Test-Play } else { Test-Say }
    } catch { Finish-Active $false $_.Exception.Message }
  }
}
Stop-All
`
