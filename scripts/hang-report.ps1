# 把卡死的 Retro Messenger 窗口里每条活此刻停在哪个函数抓下来，不停程序、不动程序。
# 用便携版调试器 cdb.exe（Windows SDK 自带的 Debugging Tools）的只读模式（-pv）：
# 只在读取的那一两秒里暂停目标，读完原样放开。
# 本文件带 BOM（UTF-8），因为报告抬头是中文；PowerShell 5.1 读无 BOM 的中文会乱码。
param(
  [string]$ProcessName = 'formal_2',
  [int]$Frames = 40,
  [switch]$NoOpen
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$cdb = Join-Path $root '..\.tooling\windows\windbg\cdb.exe'
if (-not (Test-Path $cdb)) { Write-Host "cdb.exe not found: $cdb"; exit 1 }
$proc = Get-Process -Name $ProcessName -ErrorAction SilentlyContinue |
  Sort-Object StartTime -Descending | Select-Object -First 1
if (-not $proc) { Write-Host "not running: $ProcessName.exe"; exit 1 }

# 界面线程的编号：谁拥有主窗口，谁就是负责回话的那条活
Add-Type -Namespace HangReport -Name Native -MemberDefinition '[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);'
$uiTid = 0
if ($proc.MainWindowHandle -ne [IntPtr]::Zero) {
  $ownerPid = [uint32]0
  $uiTid = [HangReport.Native]::GetWindowThreadProcessId($proc.MainWindowHandle, [ref]$ownerPid)
}

# 符号：正在跑的这一版的 .pdb（release 构建产物），其次是 exe 所在目录
$sym = @((Join-Path $root '.cache\windows\cargo-target\release'), $root) -join ';'
$logDir = Join-Path $root 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$out = Join-Path $logDir ('hang-report-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.txt')
$raw = Join-Path $env:TEMP ('hang-report-' + $proc.Id + '.out.txt')
$err = Join-Path $env:TEMP ('hang-report-' + $proc.Id + '.err.txt')
$empty = Join-Path $env:TEMP 'hang-report-empty.txt'
New-Item -ItemType File -Force -Path $empty | Out-Null

Write-Host "正在读取 $ProcessName.exe (pid $($proc.Id))，窗口保持原样 ..."
$q = [char]34
# cdb 用重定向的方式启动：没有真正的控制台时它会停在提示符上永远不退出。
$d = Start-Process -FilePath $cdb -WindowStyle Hidden -PassThru `
  -ArgumentList @('-pv', '-p', "$($proc.Id)", '-y', "$q$sym$q", '-c', ($q + "~*kn $Frames; qd" + $q)) `
  -RedirectStandardOutput $raw -RedirectStandardError $err -RedirectStandardInput $empty
$null = $d.Handle   # PowerShell 5.1 only fills in ExitCode when the handle was touched beforehand
$note = ''
if (-not $d.WaitForExit(180000)) { Stop-Process -Id $d.Id -Force; $note = '注意：cdb 180 秒内没跑完，已把它停掉；目标程序没被动过。' }

$proc.Refresh()
$pidHex = '{0:x}' -f $proc.Id
$tidHex = '{0:x}' -f $uiTid
@(
  ('进程={0}.exe  pid={1}  启动于={2}  窗口在回话={3}' -f $ProcessName, $proc.Id, $proc.StartTime, $proc.Responding),
  ('抓取时间={0}  cdb 退出码={1}  目标程序还活着={2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $d.ExitCode, (-not $proc.HasExited)),
  $note,
  ('怎么读这份报告：'),
  ('  1. 负责界面的是 {0} 号线程：在下面找 "Id: {1}.{2}" 开头的那一段，它停在哪，窗口就卡在哪。' -f $uiTid, $pidHex, $tidHex),
  ('  2. 下面每个 "#  编号  Id: ..." 段是程序里的一条活，栈从上往下是从最里层到最外层。'),
  ('  3. 以 formal_2! 开头的行是本程序自己的代码（名字是一长串字符，里面带 retro_messenger_lib 的就是）；'),
  ('     以 ntdll!/KERNELBASE!/conpty! 等开头的是 Windows 自己的函数。'),
  ''
) | Where-Object { $_ -ne '' } | Set-Content -Encoding UTF8 -Path $out
Get-Content -Encoding Default -Path $raw -ErrorAction SilentlyContinue | Add-Content -Encoding UTF8 -Path $out
Get-Content -Encoding Default -Path $err -ErrorAction SilentlyContinue | Add-Content -Encoding UTF8 -Path $out
Remove-Item -Path $raw, $err -ErrorAction SilentlyContinue

Write-Host "报告：$out"
if (-not $NoOpen) { Start-Process notepad.exe $out }
