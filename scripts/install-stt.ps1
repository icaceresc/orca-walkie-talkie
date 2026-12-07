# Installs the local voice engines for Walkie Talkie for Orca: a Python venv with faster-whisper
# (Whisper large-v3-turbo, Spanish + English, runs on the GPU when CUDA works, else on the CPU),
# its CUDA libraries and the microphone library, plus Piper with a Spanish (Argentina) voice for
# reading answers offline. Nothing paid, nothing online after the install.
# Usage: powershell -NoProfile -File scripts\install-stt.ps1
# Everything goes to %LOCALAPPDATA%\walkie\stt (venv + model cache + voices), not into the repo.
# pip also keeps its usual download cache (pip cache dir) outside that folder.
$ErrorActionPreference = 'Stop'
$model = 'large-v3-turbo'
$root = Join-Path $env:LOCALAPPDATA 'walkie\stt'
$venv = Join-Path $root 'venv'
$py = Join-Path $venv 'Scripts\python.exe'
$voices = Join-Path $root 'voices'

# Windows PowerShell 5.1 goes on after a failed program: stop at the first one that fails.
function Invoke-Step([string]$What, [scriptblock]$Run) {
  & $Run
  if ($LASTEXITCODE -ne 0) { throw "$What failed (exit $LASTEXITCODE). Nothing after it was run." }
}

# Never build through a link: the folder, its parents and what already exists inside it must be
# ordinary files and folders.
$voiceFiles = @('es_AR-daniela-high.onnx', 'es_AR-daniela-high.onnx.json') | ForEach-Object { Join-Path $voices $_ }
$checks = @($py, $venv, (Join-Path $venv 'Scripts'), (Join-Path $venv 'Lib\site-packages'), (Join-Path $root 'models'), $voices) + $voiceFiles
for ($path = $root; $path; $path = [IO.Path]::GetDirectoryName($path)) { $checks += $path }
foreach ($path in $checks) {
  if ((Test-Path -LiteralPath $path) -and ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw "$path is a junction or link: refusing to install through it."
  }
}
New-Item -ItemType Directory -Force $root | Out-Null
if (-not (Test-Path -LiteralPath $py)) { Invoke-Step 'python -m venv' { python -m venv $venv } }
Invoke-Step 'pip upgrade' { & $py -m pip install --quiet --upgrade pip }
Invoke-Step 'pip install' { & $py -m pip install --quiet faster-whisper sounddevice numpy nvidia-cublas-cu12 nvidia-cudnn-cu12 piper-tts }
$env:HF_HOME = Join-Path $root 'models'
# The model name travels as an argument to a fixed program, never inside the program's text.
Invoke-Step 'the Whisper model download' {
  # download_root is where the plugin's engine looks (src/stt/server.py), whatever HF_HUB_CACHE says.
  & $py -I -c "import sys; from faster_whisper import WhisperModel; WhisperModel(sys.argv[1], device='cpu', compute_type='int8', download_root=sys.argv[2]); print('model ready: ' + sys.argv[1])" $model (Join-Path $root 'models\hub')
}
New-Item -ItemType Directory -Force $voices | Out-Null
# Both files must exist and have content (an empty or cut file is downloaded again).
$voiceOk = { @($voiceFiles | Where-Object { -not (Test-Path -LiteralPath $_) -or (Get-Item -LiteralPath $_).Length -eq 0 }).Count -eq 0 }
if (-not (& $voiceOk)) {
  foreach ($file in $voiceFiles) { if ((Test-Path -LiteralPath $file) -and (Get-Item -LiteralPath $file).Length -eq 0) { Remove-Item -LiteralPath $file } }
  Invoke-Step 'the Piper voice download' { & $py -m piper.download_voices es_AR-daniela-high --data-dir $voices }
}
if (-not (& $voiceOk)) { throw 'The Spanish voice was not installed: a file is missing or empty.' }
Write-Output "installed: $py"
