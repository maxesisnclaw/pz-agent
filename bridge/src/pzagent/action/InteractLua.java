package pzagent.action;

import se.krka.kahlua.vm.JavaFunction;
import se.krka.kahlua.vm.KahluaTable;
import se.krka.kahlua.vm.LuaClosure;
import se.krka.kahlua.vm.Prototype;
import zombie.Lua.LuaManager;

/**
 * The in-memory Lua helper (`PZA`) behind /interact/* and /craft/start. Nothing is written to the game install: the chunk
 * is compiled with the game's own `loadstring` on the main thread and lives only in the running game's Lua state.
 *
 * <p>Why Lua and not Java: the context menus are Lua objects (`ISContextMenu`, a per-player root menu with a pooled option
 * table and a pooled sub-menu list), so building one, reading its options and resetting it has to happen with the same
 * calls the mouse path makes, inside ONE main-thread job (no frame renders in between: no flash, nothing leaks). The Lua
 * source is pure ASCII on purpose: `loadstring` mangles anything else.
 */
final class InteractLua {
    static final int VERSION = 2;

    private InteractLua() { }

    /** Main thread. Makes sure `PZA` of the right version is loaded into the game's Lua state. */
    static void ensureLoaded() {
        Object existing = LuaManager.env.rawget("PZA");
        if (existing instanceof KahluaTable table && Double.valueOf(VERSION).equals(table.rawget("version"))) {
            return;
        }
        LuaManager.env.rawset("PZA_fnInfo", (JavaFunction) (frame, argCount) -> {
            Object f = argCount > 0 ? frame.get(0) : null;
            if (f instanceof LuaClosure closure) {
                Prototype prototype = closure.prototype;
                String line = prototype.lines != null && prototype.lines.length > 0 ? String.valueOf(prototype.lines[0]) : "?";
                return frame.push("lua:" + prototype.file + ":" + prototype.name + ":" + line);
            }
            return frame.push(f == null ? "nil" : "java:" + f.getClass().getSimpleName());
        });
        Object[] loaded = LuaManager.thread.pcall(LuaManager.env.rawget("loadstring"), new Object[] {SOURCE});
        if (loaded == null || loaded.length < 2 || loaded[1] == null) {
            String reason = loaded != null && loaded.length > 2 ? String.valueOf(loaded[2]) : "loadstring failed";
            throw new pzagent.game.Lua.LuaCallException("PZA helper does not compile: " + reason);
        }
        Object[] ran = LuaManager.thread.pcall(loaded[1], new Object[0]);
        if (ran == null || ran.length == 0 || !Boolean.TRUE.equals(ran[0])) {
            String reason = ran != null && ran.length > 1 ? String.valueOf(ran[1]) : "no result";
            throw new pzagent.game.Lua.LuaCallException("PZA helper failed to initialise: " + reason);
        }
    }

    private static final String SOURCE = """
PZA = PZA or {}
local A = PZA
A.version = 2
A.tokens = A.tokens or {}
A.seq = A.seq or 0

-- pure interface management: never offered
A.NOISE = { onFavorite = true, onUnwanted = true, onWanted = true, onNoRecipes = true }
-- windows that wait for typed input / a choice: closed again at once when an unclassified click opens one
A.MODAL_TYPES = { ISTextBox = true, ISModalDialog = true, ISColorPicker = true }
-- the always-present HUD: never attributed to an operation, never closed by one
A.HUD_TYPES = { ISInventoryPage = true, ISEquippedItem = true, ISChat = true, ISHotbar = true, ISInventoryPane = true,
  ISContextMenu = true, ISToolTip = true, ISToolTipInv = true, ISUserPanelUI = true, ISMiniScoreboardUI = true }

local function stripTags(s)
  if s == nil then return nil end
  s = tostring(s)
  s = string.gsub(s, "<[^>]*>", " ")
  s = string.gsub(s, "%s+", " ")
  s = string.gsub(s, "^ ", "")
  s = string.gsub(s, " $", "")
  return s
end

local function shortName(fn)
  return string.match(fn, "([^%.:]+)$") or fn
end

local function has(s, pat)
  return string.find(s, pat) ~= nil
end

-- ===== function names (an option only carries the closure) =====
function A.buildFnMap()
  local map = {}
  for k, v in pairs(_G) do
    local tv = type(v)
    if tv == "function" then
      map[v] = tostring(k)
    elseif tv == "table" and type(k) == "string" and (string.sub(k, 1, 2) == "IS" or k == "luautils" or string.sub(k, 1, 3) == "Inv") then
      for k2, v2 in pairs(v) do
        if type(v2) == "function" and map[v2] == nil then map[v2] = k .. "." .. tostring(k2) end
      end
    end
  end
  A.fnMap = map
  A.fnMapAt = getTimestampMs()
end

function A.fnName(f)
  if f == nil then return nil end
  if not A.fnMap then A.buildFnMap() end
  local name = A.fnMap[f]
  if name then return name end
  if getTimestampMs() - (A.fnMapAt or 0) > 30000 then
    A.buildFnMap()
    name = A.fnMap[f]
    if name then return name end
  end
  return PZA_fnInfo(f)
end

-- the function an option really runs (onGetUpAndThen wraps it), and the outer one
function A.effectiveFn(o)
  if o.onSelect == nil then return nil, nil end
  local outer = A.fnName(o.onSelect)
  if o.onSelect == ISContextMenu.onGetUpAndThen and type(o.param1) == "function" then
    return A.fnName(o.param1), outer
  end
  return outer, outer
end

-- direct | panel | destructive | needs_cursor | needs_input | group
function A.classify(fn)
  if not fn then return "group" end
  local sn = shortName(fn)
  if has(fn, "^ISBuildMenu%.") or has(sn, "Placement") or has(sn, "^onPlace") or has(sn, "PlaceTrap") or has(sn, "OpenBuildWindow") or has(sn, "Cursor") then
    return "needs_cursor"
  end
  if has(sn, "Rename") or has(sn, "WriteSomething") or has(sn, "^onSetAlarm") or sn == "onSleep" or has(sn, "TextBox") or has(sn, "ColorPicker") then
    return "needs_input"
  end
  if sn == "onSmashWindow" or sn == "disassemble" or sn == "onDumpContents" or sn == "onRemoveCurtain" or sn == "equipHeavyItem" then
    return "destructive"
  end
  if has(sn, "Inspect") or sn == "openTvPanel" or sn == "showInfo" or sn == "transferFluids" or sn == "onMediaText" or sn == "onCheckMap"
      or sn == "OpenHandcraftWindow" or has(sn, "StoveSetting") or has(sn, "MicrowaveSetting")
      or has(fn, "^ISFluidContainerMenu%.") or has(fn, "^ISRadioAndTvMenu%.") then
    return "panel"
  end
  return "direct"
end

-- what a click that stops at the mouse or the keyboard can be fed (0.6.1):
-- confirm (a yes/no dialog), inputText (a text box), placeAt (a placement cursor), oven (the stove dial, optional)
function A.needOf(fn)
  if not fn then return nil end
  local sn = shortName(fn)
  if sn == "onSleep" then return "confirm" end
  if has(sn, "Rename") then return "inputText" end
  if sn == "onPlaceItemOnGround" or sn == "onPlaceTrap" then return "placeAt" end
  if has(sn, "StoveSetting") then return "oven" end
  return nil
end

-- ===== menu reset: the same effect as ISContextMenu.get's reset, but it ends invisible =====
function A.cleanup(pnum)
  local ctx = getPlayerContextMenu(pnum)
  if not ctx then return end
  ctx:hideAndChildren()
  ctx:setVisible(false)
  if ctx.instanceMap then
    for _, v in pairs(ctx.instanceMap) do
      v:setVisible(false)
      v:removeFromUIManager()
      if ctx.subMenuPool then table.insert(ctx.subMenuPool, v) end
    end
    table.wipe(ctx.instanceMap)
  end
  ctx.subOptionNums = 0
  ctx.subInstance = nil
  ctx.subMenu = nil
  ctx:clear()
  ctx.forceVisible = false
  ctx.visibleCheck = false
  ISInventoryPaneContextMenu.removeToolTip()
end

-- ===== targets =====
function A.findItem(p, id)
  local conts = ISInventoryPaneContextMenu.getContainers(p)
  for i = 0, conts:size() - 1 do
    local c = conts:get(i)
    local ok, it = pcall(c.getItemById, c, id)
    if ok and it then return it end
    local items = c:getItems()
    for j = 0, items:size() - 1 do
      local cand = items:get(j)
      if cand:getID() == id then return cand end
    end
  end
  return nil
end

-- returns ctx | nil, errorCode
function A.buildMenu(pnum, p, kind, a1, a2, a3)
  if kind == "item" then
    local it = a1
    if type(a1) == "number" then it = A.findItem(p, a1) end
    if not it then return nil, "target_not_found" end
    local inInv = false
    local cont = it:getContainer()
    if cont then
      local okc, res = pcall(cont.isInCharacterInventory, cont, p)
      if okc then inInv = res and true or false else inInv = (cont == p:getInventory()) end
    end
    local ctx = ISInventoryPaneContextMenu.createMenu(pnum, inInv, { it }, 300, 300, nil)
    if not ctx or ctx == true then return nil, "empty" end
    return ctx
  end
  local sq = getCell():getGridSquare(a1, a2, a3)
  if not sq then return nil, "target_not_found" end
  local objs = {}
  local arr = sq:getObjects()
  for i = 0, arr:size() - 1 do objs[#objs + 1] = arr:get(i) end
  if #objs == 0 then return nil, "target_not_found" end
  -- the right-click picks the square from the exact screen position of that square: x/y at the tile centre, z of the player
  local sx, sy = ISCoordConversion.ToScreen(a1 + 0.5, a2 + 0.5, a3)
  local zoom = getCore():getZoom(pnum)
  local ctx = ISContextManager.getInstance().createWorldMenu(pnum, objs[1], objs, sx / zoom, sy / zoom)
  if not ctx or ctx == true then return nil, "empty" end
  return ctx
end

-- ===== reading the options =====
function A.nodeOf(o, path)
  local fn = A.effectiveFn(o)
  local node = { path = path, label = stripTags(o.name) or "", available = not (o.notAvailable or o.isDisabled) }
  if fn then node.fn = fn; node.class = A.classify(fn); node.needs = A.needOf(fn) else node.class = "group" end
  if not node.available and o.toolTip then
    local d = stripTags(o.toolTip.description)
    if d and d ~= "" then node.reason = string.sub(d, 1, 200) end
  end
  return node
end

local function copyPath(path, i)
  local np = {}
  for k = 1, #path do np[k] = path[k] end
  np[#np + 1] = i
  return np
end

-- the whole tree (noise left out), root = the per-player root menu that owns the sub-menu instances
function A.harvest(root, ctx, path, depth, sig)
  local out = {}
  if depth > 6 then return out end
  for i = 1, ctx.numOptions - 1 do
    local o = ctx.options[i]
    if o then
      local fn = A.effectiveFn(o)
      local sn = fn and shortName(fn) or nil
      if not (sn and A.NOISE[sn]) then
        local p = copyPath(path, i)
        local node = A.nodeOf(o, p)
        if o.subOption then
          local sub = root:getSubInstance(o.subOption)
          if sub then node.children = A.harvest(root, sub, p, depth + 1, sig) end
        end
        local keep = true
        if node.class == "group" then keep = node.children ~= nil and #node.children > 0 end
        if keep then
          sig[#sig + 1] = table.concat(p, ".") .. ":" .. tostring(fn or "")
          out[#out + 1] = node
        end
      end
    end
  end
  return out
end

function A.prune(list, depth, maxDepth, includeNA)
  local out = {}
  for _, n in ipairs(list) do
    local kids = {}
    local truncated = false
    if n.children and #n.children > 0 then
      if depth < maxDepth then kids = A.prune(n.children, depth + 1, maxDepth, includeNA) else truncated = true end
    end
    local keep
    if n.class == "group" then keep = (#kids > 0) or truncated else keep = includeNA or n.available end
    if keep then
      n.children = kids
      if truncated then n.truncated = true end
      out[#out + 1] = n
    end
  end
  return out
end

function A.options(pnum, kind, a1, a2, a3, maxDepth, includeNA)
  local p = getSpecificPlayer(pnum)
  local root = getPlayerContextMenu(pnum)
  if root and root:isVisible() then return { ok = false, err = "menu_busy" } end
  local okb, ctx, err = pcall(A.buildMenu, pnum, p, kind, a1, a2, a3)
  if not okb then A.cleanup(pnum); return { ok = false, err = "lua_error", message = tostring(ctx) } end
  if not ctx then
    A.cleanup(pnum)
    if err == "empty" then return { ok = true, options = {}, sig = "" } end
    return { ok = false, err = err or "no_menu" }
  end
  local sig = {}
  local okh, tree = pcall(A.harvest, ctx, ctx, {}, 1, sig)
  A.cleanup(pnum)
  if not okh then return { ok = false, err = "lua_error", message = tostring(tree) } end
  return { ok = true, options = A.prune(tree, 1, maxDepth, includeNA), sig = table.concat(sig, ";") }
end

-- ===== UI ownership: which window did THIS operation open =====
local function uiHas(el)
  local jo = el.javaObject
  if not jo then return false end
  local l = UIManager.getUI()
  for i = 0, l:size() - 1 do
    if l:get(i) == jo then return true end
  end
  return false
end

function A.installHook()
  if A.hooked and ISUIElement.addToUIManager == A.hooked then return end
  if ISUIElement.addToUIManager ~= A.hooked then A.orig = ISUIElement.addToUIManager end
  A.hooked = function(self, ...)
    local tag = A.activeTag
    local record = false
    if tag and not tag.closed and not A.HUD_TYPES[tostring(self.Type)] and not uiHas(self) then
      record = true
      for _, e in ipairs(tag.els) do if e == self then record = false end end
    end
    local r = A.orig(self, ...)
    if record then
      tag.els[#tag.els + 1] = self
      -- the stove dial is built late (after the walk to the stove): the fed values are applied the moment it exists
      if tag.feed and tostring(self.Type) == "ISOvenUI" then
        local okf, res = pcall(A.applyOven, tag, self)
        tag.feedResult = okf and res or { ok = false, err = "lua_error", message = tostring(res) }
      end
    end
    return r
  end
  ISUIElement.addToUIManager = A.hooked
  -- an action queued while a tag is active (inside the click, or inside a stamped action's own callbacks) joins that tag
  if not (A.addHooked and ISTimedActionQueue.add == A.addHooked) then
    if ISTimedActionQueue.add ~= A.addHooked then A.origAdd = ISTimedActionQueue.add end
    A.addHooked = function(action, ...)
      if A.activeTag and action and not action.__pzaTag then A.stampAction(action, A.activeTag) end
      return A.origAdd(action, ...)
    end
    ISTimedActionQueue.add = A.addHooked
  end
end

-- every lifecycle callback of a stamped action runs with its tag active: windows it creates later (ISOvenUITimedAction pops
-- itself off the queue and only then builds its window) and actions it queues belong to the same operation
function A.stampAction(a, tag)
  a.__pzaTag = tag
  for _, name in ipairs({ "start", "update", "perform", "stop", "waitToStart", "complete" }) do
    local f = a[name]
    if type(f) == "function" then
      a[name] = function(self, ...)
        local prev = A.activeTag
        A.activeTag = self.__pzaTag
        local r1, r2, r3 = f(self, ...)
        A.activeTag = prev
        return r1, r2, r3
      end
    end
  end
end

function A.stampQueue(p, tag)
  local q = ISTimedActionQueue.getTimedActionQueue(p)
  if q and q.queue then
    for _, a in ipairs(q.queue) do
      if not a.__pzaTag then A.stampAction(a, tag) end
    end
  end
end
function A.queueTypes(p)
  local out = {}
  local q = ISTimedActionQueue.getTimedActionQueue(p)
  if q and q.queue then
    for _, a in ipairs(q.queue) do out[#out + 1] = tostring(a.Type or a.Name or "?") end
  end
  return out
end

local function describeEls(tag)
  local out = {}
  for _, el in ipairs(tag.els) do
    out[#out + 1] = { className = tostring(el.Type), title = stripTags(el.title) or "" }
  end
  return out
end

-- closes ONLY the windows this token's operation opened (never anything that was already there), then drops the references
function A.closeUi(id)
  local tag = A.tokens[id]
  if not tag then return { found = false, closed = {} } end
  local closed = {}
  for _, el in ipairs(tag.els) do
    local cls = tostring(el.Type)
    local title = stripTags(el.title) or ""
    -- some windows (ISOvenUI) have a BUTTON field named close that shadows the method: only a real function is called
    if type(el.close) == "function" then pcall(function() el:close() end) end
    pcall(function() el:setVisible(false) end)
    pcall(function() el:removeFromUIManager() end)
    closed[#closed + 1] = { className = cls, title = title }
  end
  tag.closed = true
  A.tokens[id] = nil
  return { found = true, closed = closed }
end

function A.purgeTokens()
  local now = getTimestampMs()
  local n = 0
  for id, tag in pairs(A.tokens) do
    n = n + 1
    if now - tag.ms > 900000 then A.tokens[id] = nil end
  end
  return n
end

-- ===== feeding the mouse / keyboard (0.6.1): the same final calls a click makes, nothing bypassed =====
-- stove dial: knobs set (and written into the stove, or the next frame's update would reset them), then the OK button is pressed
function A.applyOven(tag, ui)
  local f = tag.feed
  local oven = ui.oven
  local r = { ok = true, ui = "ISOvenUI" }
  r.activatedBefore = oven:Activated() and true or false
  if f.ovenTemp ~= nil then ui.tempKnob:setKnobPosition(f.ovenTemp) end
  if f.ovenTimer ~= nil then ui.timerKnob:setKnobPosition(f.ovenTimer) end
  if f.ovenTemp ~= nil or f.ovenTimer ~= nil then ui:ChangeKnob() end
  r.temp = ui.tempKnob:getValue()
  r.timer = ui.timerKnob:getValue()
  local press = f.ovenToggle ~= false
  if f.ovenWant == "on" then press = not r.activatedBefore end
  if f.ovenWant == "off" then press = r.activatedBefore end
  local powered = oven:getContainer() ~= nil and oven:getContainer():isPowered()
  r.powered = powered and true or false
  if press and powered then
    ui:onClick(ui.ok)
    r.pressed = true
  else
    r.pressed = false
    if press and not powered then r.err = "no_power" end
  end
  r.activatedAfter = oven:Activated() and true or false
  return r
end

-- placement cursor: the fields the mouse writes every frame are written by hand, validated, then tryBuild (what the click calls)
function A.feedPlace(p, pnum, cursor, x, y, z)
  local sq = getCell():getGridSquare(x, y, z)
  if not sq then return { ok = false, err = "target_not_found", message = "no loaded square there" } end
  cursor.selectedSqDrop = sq
  cursor.render3DItemXOffset = 0.5
  cursor.render3DItemYOffset = 0.5
  cursor.render3DItemRot = 0
  cursor.render3DItemZOffset = cursor:getSurface(sq)
  local valid = cursor:isValid(sq, false)
  if not valid then return { ok = false, err = "invalid_placement", message = "the game says that square cannot take it (out of reach, blocked, in a wall or too heavy)" } end
  cursor:tryBuild(x, y, z)
  return { ok = true, placedAt = { x = x, y = y, z = z } }
end

-- yes/no dialog and text box: filled in and confirmed through the dialog's own button handler
function A.feedModals(tag, feed)
  local kept = {}
  local done = {}
  local typed = false
  for _, el in ipairs(tag.els) do
    local t = tostring(el.Type)
    if t == "ISModalDialog" and feed.confirm and el.yes then
      el:onClick(el.yes)
      done[#done + 1] = "confirm"
    elseif t == "ISTextBox" and feed.inputText ~= nil and el.yes and el.entry then
      el.entry:setText(feed.inputText)
      el:onClick(el.yes)
      typed = true
      done[#done + 1] = "inputText"
    else
      kept[#kept + 1] = el
    end
  end
  -- the text box leaves its hidden colour picker behind: it is part of the same answer
  if typed then
    local rest = {}
    for _, el in ipairs(kept) do
      if tostring(el.Type) == "ISColorPicker" then
        pcall(function() el:setVisible(false) end)
        pcall(function() el:removeFromUIManager() end)
      else
        rest[#rest + 1] = el
      end
    end
    kept = rest
  end
  tag.els = kept
  return done
end

-- how a token's operation stands: actions of it still queued, windows it owns, what the feed did
function A.status(id)
  local tag = A.tokens[id]
  if not tag then return { found = false } end
  local p = getSpecificPlayer(0)
  local pending = 0
  local q = ISTimedActionQueue.getTimedActionQueue(p)
  if q and q.queue then
    for _, a in ipairs(q.queue) do if a.__pzaTag == tag then pending = pending + 1 end end
  end
  return { found = true, pending = pending, windows = describeEls(tag), feed = tag.feedResult }
end

-- ===== invoke: rebuild the menu, walk the index path, click exactly like ISContextMenu:onMouseUp =====
function A.invoke(pnum, kind, a1, a2, a3, pathStr, expectFn, confirm, inputText, px, py, pz, ovenToggle, ovenWant, ovenTemp, ovenTimer)
  local p = getSpecificPlayer(pnum)
  local root = getPlayerContextMenu(pnum)
  if root and root:isVisible() then return { ok = false, err = "menu_busy" } end
  local okb, ctx, err = pcall(A.buildMenu, pnum, p, kind, a1, a2, a3)
  if not okb then A.cleanup(pnum); return { ok = false, err = "lua_error", message = tostring(ctx) } end
  if not ctx then A.cleanup(pnum); return { ok = false, err = (err == "empty") and "option_changed" or (err or "no_menu") } end
  local path = {}
  for n in string.gmatch(pathStr, "%d+") do path[#path + 1] = tonumber(n) end
  local node = ctx
  local opt
  for lvl, idx in ipairs(path) do
    opt = nil
    if node and idx >= 1 and idx < node.numOptions then opt = node.options[idx] end
    if not opt then A.cleanup(pnum); return { ok = false, err = "option_changed", message = "no option at path index " .. tostring(idx) } end
    if lvl < #path then
      if not opt.subOption then A.cleanup(pnum); return { ok = false, err = "option_changed", message = "path goes below an option without a submenu" } end
      node = ctx:getSubInstance(opt.subOption)
    end
  end
  local fn, outer = A.effectiveFn(opt)
  local label = stripTags(opt.name) or ""
  if opt.onSelect == nil then A.cleanup(pnum); return { ok = false, err = "option_changed", message = "that entry is a submenu header" } end
  if expectFn and expectFn ~= "" and expectFn ~= fn and expectFn ~= outer then
    A.cleanup(pnum)
    return { ok = false, err = "option_changed", message = "the option at that path now runs " .. tostring(fn), fn = fn, label = label }
  end
  local cls = A.classify(fn)
  local need = A.needOf(fn)
  local fed = (need == "confirm" and confirm == true) or (need == "inputText" and inputText ~= nil) or (need == "placeAt" and px ~= nil)
  if (cls == "needs_cursor" or cls == "needs_input") and not fed then
    A.cleanup(pnum)
    return { ok = false, err = "unsupported_interactive_input", class = cls, fn = fn, label = label, needs = need }
  end
  if opt.notAvailable or opt.isDisabled then
    local reason = opt.toolTip and stripTags(opt.toolTip.description) or nil
    A.cleanup(pnum)
    return { ok = false, err = "not_available", fn = fn, label = label, reason = reason }
  end
  -- a placement is checked before anything is clicked: the square has to be loaded
  if need == "placeAt" and px ~= nil and not getCell():getGridSquare(px, py, pz) then
    A.cleanup(pnum)
    return { ok = false, err = "target_not_found", message = "the placement square is not loaded", fn = fn, label = label }
  end
  A.installHook()
  A.purgeTokens()
  A.seq = A.seq + 1
  local tag = { id = "ui-" .. A.seq, els = {}, ms = getTimestampMs() }
  tag.feed = { confirm = confirm == true, inputText = inputText, ovenToggle = ovenToggle, ovenWant = ovenWant, ovenTemp = ovenTemp, ovenTimer = ovenTimer }
  local before = A.queueTypes(p)
  A.activeTag = tag
  ISContextMenu.globalPlayerContext = pnum
  ctx:closeAll()
  local okc, e = pcall(opt.onSelect, opt.target, opt.param1, opt.param2, opt.param3, opt.param4, opt.param5, opt.param6, opt.param7, opt.param8, opt.param9, opt.param10)
  A.stampQueue(p, tag)
  A.cleanup(pnum)
  if not okc then
    A.activeTag = nil
    A.tokens[tag.id] = tag
    A.closeUi(tag.id)
    return { ok = false, err = "interact_failed", message = tostring(e), fn = fn, label = label }
  end
  -- what the click stopped at is answered with what was fed (inside the tag, so what the answer queues belongs to this operation too)
  local fedWhat = {}
  local drag = getCell():getDrag(pnum)
  if need == "placeAt" and px ~= nil and drag then
    local okp, res = pcall(A.feedPlace, p, pnum, drag, px, py, pz)
    if not okp then res = { ok = false, err = "lua_error", message = tostring(res) } end
    if not res.ok then
      A.activeTag = nil
      if getCell():getDrag(pnum) then getCell():setDrag(nil, pnum) end
      A.tokens[tag.id] = tag
      A.closeUi(tag.id)
      ISTimedActionQueue.clear(p)
      res.fn = fn
      res.label = label
      return res
    end
    fedWhat[#fedWhat + 1] = "placeAt"
    if getCell():getDrag(pnum) == drag then getCell():setDrag(nil, pnum) end
  elseif need == "confirm" or need == "inputText" then
    local okm, done = pcall(A.feedModals, tag, tag.feed)
    if not okm then
      A.activeTag = nil
      A.tokens[tag.id] = tag
      A.closeUi(tag.id)
      return { ok = false, err = "interact_failed", message = tostring(done), fn = fn, label = label }
    end
    for _, d in ipairs(done) do fedWhat[#fedWhat + 1] = d end
  end
  A.activeTag = nil
  A.stampQueue(p, tag)
  -- a click that turned out to wait for the mouse or the keyboard (not caught by its name, or nothing was fed): undone on the spot
  drag = getCell():getDrag(pnum)
  local modal = false
  for _, el in ipairs(tag.els) do
    if A.MODAL_TYPES[tostring(el.Type)] then modal = true end
  end
  if drag or modal then
    if drag then getCell():setDrag(nil, pnum) end
    A.tokens[tag.id] = tag
    A.closeUi(tag.id)
    ISTimedActionQueue.clear(p)
    return { ok = false, err = "unsupported_interactive_input", class = drag and "needs_cursor" or "needs_input", fn = fn, label = label, posthoc = true, needs = need }
  end
  local after = A.queueTypes(p)
  local r = { ok = true, accepted = true, fn = fn, label = label, class = cls, queue = after, instant = (#after <= #before), fed = fedWhat, ovenFeedPending = (need == "oven") }
  if #tag.els > 0 or #after > #before then
    A.tokens[tag.id] = tag
    r.uiToken = tag.id
  else
    tag.closed = true
  end
  r.openedUi = describeEls(tag)
  return r
end

-- ===== crafting: HandcraftLogic in manual mode (ISHandcraftAction.FromLogic fails in the automatic mode) =====
function A.findRecipe(name)
  local sm = ScriptManager.instance
  local r = sm:getCraftRecipe(name)
  if r then return r end
  return sm:getCraftRecipe("Base." .. name)
end

function A.craftStart(pnum, recipeName, keyItem)
  local p = getSpecificPlayer(pnum)
  local rec = A.findRecipe(recipeName)
  if not rec then return { ok = false, err = "recipe_not_found" } end
  local r = { recipe = rec:getName() }
  local containers = ISInventoryPaneContextMenu.getContainers(p)
  local logic = HandcraftLogic.new(p, nil, nil)
  logic:setContainers(containers)
  if not logic:isValidRecipeForCharacter(rec) then r.ok = false; r.err = "recipe_unavailable"; return r end
  logic:setIsoObject(logic:findCraftSurface(p, 2))
  local key = keyItem
  if type(key) == "number" then key = A.findItem(p, key) end
  if not key then
    local all = logic:getAllItems()
    for i = 0, all:size() - 1 do
      local it = all:get(i)
      if CraftRecipeManager.isItemValidForRecipe(rec, it, p) and not CraftRecipeManager.isItemToolForRecipe(rec, it, p) then key = it; break end
    end
    if not key then
      for i = 0, all:size() - 1 do
        local it = all:get(i)
        if CraftRecipeManager.isItemValidForRecipe(rec, it, p) then key = it; break end
      end
    end
  end
  r.keyItem = key and key:getFullType() or nil
  if key then logic:setRecipeFromContextClick(rec, key) else logic:setRecipe(rec); logic:autoPopulateInputs() end
  if not logic:canPerformCurrentRecipe() then r.ok = false; r.err = "cannot_perform"; return r end
  local before = A.queueTypes(p)
  -- inputs that are not in the main inventory are brought over first (what OnNewCraft does)
  local items = logic:getRecipeData():getAllInputItems()
  if not rec:isCanBeDoneFromFloor() then
    for i = 1, items:size() do
      local it = items:get(i - 1)
      if it:getContainer() ~= p:getInventory() then ISInventoryPaneContextMenu.transferIfNeeded(p, it) end
    end
  end
  local action = ISEntityUI.HandcraftStart(p, logic, false, true, nil)
  if not action then r.ok = false; r.err = "craft_refused"; return r end
  action:setOnComplete(function() logic:stopCraftAction() end)
  logic:startCraftAction(action)
  local after = A.queueTypes(p)
  r.ok = true
  r.accepted = #after > #before
  r.queue = after
  return r
end

return "PZA loaded"
""";
}
