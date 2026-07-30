-- SPDX-License-Identifier: MIT
--
-- WirePlumber 0.5 policy for Overseer's real Assistant playback stream.
-- It owns only softVolumes for the lifetime of this WirePlumber process.

local cutils = require ("common-utils")

local ASSISTANT_ROLE = "Assistant"
local DUCK_LEVEL = 0.30

local assistant_nodes = {}
local ducked_nodes = {}
local bootstrapping = true
local startup_regular_nodes = {}

local function is_bound (node)
  return (node:get_active_features () & Feature.Proxy.BOUND) ~= 0
end

local function key_for (node)
  return tostring (node.id)
end

local function is_playback (node)
  return is_bound (node) and node.properties ["media.class"] == "Stream/Output/Audio"
end

local function is_assistant (node)
  return is_playback (node) and node.properties ["media.role"] == ASSISTANT_ROLE
end

local function is_regular (node)
  return is_playback (node) and node.properties ["media.role"] ~= ASSISTANT_ROLE
end

local function get_soft_volumes (node)
  if not is_bound (node) then
    return nil
  end
  for param in node:iterate_params ("Props") do
    local props = cutils.parseParam (param, "Props")
    if props and props.softVolumes then
      return props.softVolumes
    end
  end
  return nil
end

local function set_soft_volumes (node, volumes)
  if not is_bound (node) then
    return false
  end
  local pod_values = { "Spa:Float" }
  for _, volume in ipairs (volumes) do
    table.insert (pod_values, volume)
  end
  node:set_param ("Props", Pod.Object {
    "Spa:Pod:Object:Param:Props", "Props",
    softVolumes = Pod.Array (pod_values),
  })
  return true
end

local function assistant_running ()
  return next (assistant_nodes) ~= nil
end

local function duck (node)
  local key = key_for (node)
  if not is_regular (node) or ducked_nodes [key] or
      startup_regular_nodes [key] then
    return
  end
  local original = get_soft_volumes (node)
  if not original then
    return
  end
  local ducked = {}
  for _, volume in ipairs (original) do
    table.insert (ducked, volume * DUCK_LEVEL)
  end
  if set_soft_volumes (node, ducked) then
    ducked_nodes [key] = original
  end
end

local function restore_all (node_om)
  for key, volumes in pairs (ducked_nodes) do
    local node = node_om:lookup {
      Constraint { "id", "=", tonumber (key), type = "gobject" },
    }
    if node then
      set_soft_volumes (node, volumes)
    end
    ducked_nodes [key] = nil
  end
end

local function reconcile (node_om)
  if bootstrapping then
    return
  end
  if assistant_running () then
    for node in node_om:iterate {
      type = "node",
      Constraint { "media.class", "=", "Stream/Output/Audio" },
    } do
      duck (node)
    end
  else
    restore_all (node_om)
  end
end

SimpleEventHook {
  name = "overseer/assistant-duck-state",
  interests = {
    EventInterest {
      Constraint { "event.type", "=", "node-state-changed" },
      Constraint { "media.class", "=", "Stream/Output/Audio" },
    },
  },
  execute = function (event)
    local source = event:get_source ()
    local node = event:get_subject ()
    local next_state = event:get_properties () ["event.subject.new-state"]
    local node_om = source:call ("get-object-manager", "node")

    if is_assistant (node) then
      if next_state == "running" then
        assistant_nodes [key_for (node)] = true
      else
        assistant_nodes [key_for (node)] = nil
      end
      reconcile (node_om)
    elseif is_regular (node) and next_state == "running" and
        assistant_running () then
      duck (node)
    end
  end,
}:register ()

SimpleEventHook {
  name = "overseer/assistant-duck-removed",
  interests = {
    EventInterest {
      Constraint { "event.type", "=", "node-removed" },
      Constraint { "media.class", "=", "Stream/Output/Audio" },
    },
  },
  execute = function (event)
    local source = event:get_source ()
    local key = tostring (event:get_subject ().id)
    if assistant_nodes [key] then
      assistant_nodes [key] = nil
      reconcile (source:call ("get-object-manager", "node"))
    else
      ducked_nodes [key] = nil
    end
  end,
}:register ()

-- Do not adopt existing playback after WirePlumber starts. That avoids
-- multiplying a residual softVolume from a session-manager restart. New
-- streams are handled normally; pre-existing streams remain out of scope
-- until their client recreates them.
Core.timeout_add (1000, function ()
  local node_om = cutils.get_object_manager ("node")
  for node in node_om:iterate {
    type = "node",
    Constraint { "media.class", "=", "Stream/Output/Audio" },
  } do
    if is_regular (node) then
      startup_regular_nodes [key_for (node)] = true
    end
  end
  assistant_nodes = {}
  bootstrapping = false
  return false
end)
