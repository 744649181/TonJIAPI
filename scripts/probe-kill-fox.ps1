$foxes = Get-Process camoufox,firefox -ErrorAction SilentlyContinue
Write-Output "fox procs found: $($foxes.Count)"
foreach ($f in $foxes) {
    Write-Output "killing $($f.ProcessName) PID $($f.Id)"
    Stop-Process -Id $f.Id -Force -ErrorAction SilentlyContinue
}
Start-Sleep -Seconds 3
$remaining = (Get-Process camoufox,firefox -ErrorAction SilentlyContinue | Measure-Object).Count
Write-Output "remaining: $remaining"
