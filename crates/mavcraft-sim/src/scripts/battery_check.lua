-- Battery check: warn once when the pack drops below 3.6 V per cell.
local CELLS = 4
local WARN_V = 3.6
local warned = false

local function update()
  local v = battery:voltage(0)
  if v and not warned and v / CELLS < WARN_V then
    gcs:send_text(4, string.format("Battery check: %.2f V per cell", v / CELLS))
    warned = true
  end
  return update, 1000
end

gcs:send_text(6, "Battery check: watching 4S pack")
return update, 1000
