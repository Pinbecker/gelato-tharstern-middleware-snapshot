# Fetch-All-Customers.ps1
# Retrieves ALL Customers and their Codes from Tharstern and saves to CSV

# 1. Load the .env from the root
Get-Content ".env" | ForEach-Object {
    if ($_ -match "=") {
        $name, $value = $_.Split('=', 2).Trim()
        [Environment]::SetEnvironmentVariable($name, $value, "Process")
    }
}

# 2. Connect
. .\Tools\Connect-Tharstern.ps1

$pageSize = 200
$allCustomers = New-Object System.Collections.Generic.List[Object] 

# 3. Get the Total Count first
Write-Host "Querying API for total customer count..." -ForegroundColor Cyan
$initialUrl = "$($global:Tharstern.BaseUrl)/api/customers?paging_startIndex=0&paging_numberOfRecords=1"

try {
    $initialRes = Invoke-RestMethod -Method GET -Uri $initialUrl -Headers $global:Tharstern.Headers
    $totalItems = $initialRes.Details.TotalItemCount
}
catch {
    Write-Error "Could not contact API to get counts. Error: $_"
    exit
}

Write-Host "Total Customers to Download: $totalItems" -ForegroundColor Yellow

# 4. Iterate using the deterministic loop
for ($i = 0; $i -lt $totalItems; $i += $pageSize) {
    
    $uri = "$($global:Tharstern.BaseUrl)/api/customers?paging_startIndex=$i&paging_numberOfRecords=$pageSize"
    
    Write-Host "Fetching index $i to $($i + $pageSize)... " -NoNewline
    
    try {
        $response = Invoke-RestMethod -Method GET -Uri $uri -Headers $global:Tharstern.Headers
        
        if ($response.Details -and $response.Details.Items) {
            $batchCount = $response.Details.Items.Count
            
            # Add this batch to the master list
            $response.Details.Items | ForEach-Object { $allCustomers.Add($_) }
            
            Write-Host "OK (Got $batchCount items)" -ForegroundColor Green
        }
    } catch {
        Write-Host "FAILED. Error: $_" -ForegroundColor Red
    }
}

# 5. Save Data as CSV
$libPath = "Reference_Data"
if (-not (Test-Path $libPath)) { New-Item -ItemType Directory -Path $libPath | Out-Null }
$outFile = Join-Path $libPath "Customers.csv"

Write-Host "Exporting to CSV: $outFile" -ForegroundColor Cyan

# Select specific columns and export
$allCustomers | Select-Object ID, Code, Name | Export-Csv -Path $outFile -NoTypeInformation -Encoding utf8

Write-Host "------------------------------------------------" -ForegroundColor Green
Write-Host "COMPLETE. Total Exported: $($allCustomers.Count)" -ForegroundColor Green
Write-Host "You can now open $outFile in Excel." -ForegroundColor Green