# Build-Capability-Map.ps1
# Generates "Process_Capabilities.json" for the Web App

. .\Connect-Tharstern.ps1

# 1. Load the list of Product Types we care about
$masterFile = "ProductType_Master.json"
if (Test-Path $masterFile) {
    $blueprints = Get-Content $masterFile | ConvertFrom-Json
} else {
    Write-Warning "Master file not found, fetching from API..."
    $blueprints = (Invoke-RestMethod -Method GET -Uri "$($global:Tharstern.BaseUrl)/api/producttypes" -Headers $global:Tharstern.Headers).Details.Items
}

$CapabilityMap = [ordered]@{}

# ---------------------------------------------------------
# HELPER: Fetch Machines for a Process
# ---------------------------------------------------------
function Get-Machines ($ptId, $procId) {
    $url = "$($global:Tharstern.BaseUrl)/api/data/producttypes/$ptId/processtypes/$procId/costcentres"
    try {
        $data = Invoke-RestMethod -Method GET -Uri $url -Headers $global:Tharstern.Headers
        if ($data.Details.Items) {
            # Return a simplified object
            return $data.Details.Items | Select-Object @{N='ID';E={$_.ID}}, @{N='Name';E={$_.Description}}, @{N='Code';E={$_.Code}}, @{N='IsDefault';E={$_.IsDefaultCostCentre}}
        }
    } catch {
        return @()
    }
    return @()
}

# ---------------------------------------------------------
# MAIN LOOP
# ---------------------------------------------------------
foreach ($bp in $blueprints) {
    $id = $bp.ID
    $name = $bp.Name
    
    Write-Host "Mapping Capabilities for [$id] $name..." -ForegroundColor Cyan

    # A. GLOBAL PROCESSES
    # Re-fetch full definition
    $fullDef = (Invoke-RestMethod -Method GET -Uri "$($global:Tharstern.BaseUrl)/api/producttypes?id=$id" -Headers $global:Tharstern.Headers).Details.Items[0]
    
    $globalProcs = @()
    if ($fullDef.Processes) {
        foreach ($proc in $fullDef.Processes) {
            $machines = Get-Machines -ptId $id -procId $proc.ProcessTypeID
            if ($machines.Count -gt 0) {
                $globalProcs += [ordered]@{
                    Name = $proc.Name
                    ProcessTypeID = $proc.ProcessTypeID
                    Options = $machines
                }
            }
        }
    }

    # B. PART PROCESSES
    $partProcs = @()
    if ($fullDef.Parts) {
        foreach ($part in $fullDef.Parts) {
            $pProcs = @()
            if ($part.Processes) {
                foreach ($proc in $part.Processes) {
                    $machines = Get-Machines -ptId $id -procId $proc.ProcessTypeID
                    if ($machines.Count -gt 0) {
                        $pProcs += [ordered]@{
                            Name = $proc.ProcessType
                            ProcessTypeID = $proc.ProcessTypeID
                            Options = $machines
                        }
                    }
                }
            }
            if ($pProcs.Count -gt 0) {
                $partProcs += [ordered]@{
                    PartName = $part.Name
                    PartID = $part.ID
                    Processes = $pProcs
                }
            }
        }
    }

    # Add to Master Map using STRING key to avoid array index error
    $key = "$id"
    $CapabilityMap[$key] = [ordered]@{
        Name = $name
        GlobalProcesses = $globalProcs
        PartProcesses = $partProcs
    }
}

# Save to Reference Library
$libPath = "Reference library for papers, presses, sizes"
if (-not (Test-Path $libPath)) { New-Item -ItemType Directory -Path $libPath | Out-Null }
$outFile = Join-Path $libPath "Process_Capabilities.json"

$CapabilityMap | ConvertTo-Json -Depth 10 | Set-Content -Path $outFile
Write-Host "--------------------------------------------" -ForegroundColor Green
Write-Host "Capability Map Generated: $outFile" -ForegroundColor Green