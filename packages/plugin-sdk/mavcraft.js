/*
 * MavCraft plugin SDK, host API 1. MIT licence, so plugins under any licence can ship it.
 *
 * A UI plugin runs in a sandboxed frame with no access to MavCraft, the
 * network or the computer. Everything goes through this small client, which
 * talks to MavCraft's broker with postMessage. The broker checks each call
 * against the permissions in plugin.toml.
 *
 * MavCraft serves this file to every plugin at "_sdk/mavcraft.js" (and the
 * look at "_sdk/mavcraft.css"), so a plugin page only needs:
 *
 *   <link rel="stylesheet" href="_sdk/mavcraft.css">
 *   <script src="_sdk/mavcraft.js"></script>
 *   <script src="main.js"></script>
 */
(function () {
  "use strict";
  var API = 1;
  var seq = 0;
  var pending = {};
  var listeners = {};
  var subs = {};
  var info = null;
  var helloId = -1;
  var readyResolve;
  var ready = new Promise(function (r) {
    readyResolve = r;
  });

  function call(name, args) {
    return new Promise(function (resolve, reject) {
      var id = ++seq;
      pending[id] = { resolve: resolve, reject: reject };
      window.parent.postMessage({ mcp: API, id: id, call: name, args: args === undefined ? null : args }, "*");
      setTimeout(function () {
        if (pending[id]) {
          delete pending[id];
          reject(new Error(name + ": MavCraft didn't answer"));
        }
      }, 30000);
    });
  }

  function emit(ev, data) {
    (listeners[ev] || []).slice().forEach(function (cb) {
      try {
        cb(data);
      } catch (e) {
        console.error(e);
      }
    });
  }

  function applyLook(look) {
    if (!look) return;
    var root = document.documentElement;
    Object.keys(look.vars || {}).forEach(function (k) {
      root.style.setProperty(k, look.vars[k]);
    });
    root.dataset.theme = look.theme;
  }

  window.addEventListener("message", function (e) {
    if (e.source !== window.parent) return;
    // The answer to hello carries this page's own channel: settings (with
    // the plugin's secrets) come only that way.
    if (e.ports && e.ports[0] && e.data && e.data.mcp === API && e.data.re === helloId) {
      e.ports[0].onmessage = function (pe) {
        receive(pe.data);
      };
    }
    receive(e.data);
  });

  function receive(m) {
    if (!m || m.mcp !== API) return;
    if (m.re) {
      var p = pending[m.re];
      if (!p) return;
      delete pending[m.re];
      if (m.ok) p.resolve(m.value);
      else p.reject(new Error(m.error || "refused"));
      return;
    }
    if (m.ev === "telemetry") {
      Object.keys(subs).forEach(function (k) {
        subs[k](m.data);
      });
      return;
    }
    if (m.ev === "look") {
      applyLook(m.data);
      if (info) info.look = m.data;
    }
    if (m.ev === "lang" && info) info.lang = m.data;
    if (m.ev === "config" && info && info.gadget) info.gadget.config = m.data;
    emit(m.ev, m.data);
  }

  var subN = 0;
  var mavcraft = {
    api: API,
    /** Resolves with { api, plugin: {id, name, version}, gadget: {id, instance, config} | null, lang, look, units }. */
    ready: ready,
    /** The same object as `ready` gives, once it has resolved (else null). */
    get info() {
      return info;
    },
    /** Listen to "look" (theme changed), "lang" (language changed), "config" (gadget settings changed), "settings" (the pilot changed one of its [[settings]]), "command", "job" (one of this plugin's flight jobs changed) and "plan" (the plan in the Plan view, after plan.watch()). */
    on: function (ev, cb) {
      (listeners[ev] = listeners[ev] || []).push(cb);
      return function () {
        listeners[ev] = (listeners[ev] || []).filter(function (x) {
          return x !== cb;
        });
      };
    },
    telemetry: {
      /**
       * Get the active vehicle's values, at most 4 times a second, only while
       * the plugin is shown. `fields`: see docs/plugins.md (lat, lon, alt_rel,
       * armed, mode, groundspeed, battery_remaining ...). Needs telemetry.read.
       * `cb` gets { vehicle: {sysid, name, class, firmware, sim} | null, values: {...} }.
       */
      subscribe: function (fields, cb) {
        var k = String(++subN);
        subs[k] = cb;
        call("telemetry.subscribe", { key: k, fields: fields }).catch(function (e) {
          delete subs[k];
          console.error(e);
        });
        return function () {
          delete subs[k];
          call("telemetry.unsubscribe", { key: k }).catch(function () {});
        };
      },
    },
    /** The connected vehicles (name, class, firmware, armed, sim, position). Needs telemetry.read. */
    vehicles: function () {
      return call("vehicles");
    },
    net: {
      /**
       * GET (or POST) an https URL on a domain plugin.toml lists under [net].
       * MavCraft makes the request, so there is no CORS. Answers up to 8 MB.
       * Needs net. opts: { method: "GET" | "POST", body: string (at most
       * 64 KB), contentType: "application/x-www-form-urlencoded" (default)
       * or "application/json" }. Resolves with { status, contentType, text(), json() }.
       */
      fetch: function (url, opts) {
        var o = opts || {};
        var args = { url: String(url) };
        if (o.method) args.method = String(o.method);
        if (o.body !== undefined && o.body !== null) args.body = String(o.body);
        if (o.contentType) args.contentType = String(o.contentType);
        return call("net.fetch", args).then(function (r) {
          return {
            status: r.status,
            ok: r.status >= 200 && r.status < 300,
            contentType: r.contentType,
            text: function () {
              return Promise.resolve(r.body);
            },
            json: function () {
              return Promise.resolve(JSON.parse(r.body));
            },
          };
        });
      },
    },
    settings: {
      /** Its [[settings]] (plugin.toml) as the pilot set them on its page: { id: value }. No permission. A "settings" event follows each change. */
      get: function () {
        return call("settings.get");
      },
    },
    storage: {
      /** The plugin's saved object ({} at first). Needs storage. */
      get: function () {
        return call("storage.get");
      },
      /** Save an object (JSON, up to 256 KB). Needs storage. */
      set: function (value) {
        return call("storage.set", { value: value });
      },
    },
    map: {
      /**
       * Draw GeoJSON (Point, LineString, Polygon and Multi*, up to 2 MB) on one
       * of its live [[map_layers]] (live = true), on every map: 2D, 3D and
       * pop-out. Feature properties: name, description (the card shown on
       * click), stroke, fill, fill-opacity, stroke-width, stroke-dasharray.
       * Replaces what the layer showed. Needs map.layer.
       */
      set: function (layer, geojson) {
        return call("map.set", { layer: String(layer), geojson: geojson });
      },
      /** Empty one of its live map layers. Needs map.layer. */
      clear: function (layer) {
        return call("map.clear", { layer: String(layer) });
      },
      /** The middle of the main window's map (2D or 3D, Fly or Plan) and its zoom ({ lat, lon, zoom }), or null before a map has shown. Needs map.layer. */
      view: function () {
        return call("map.view");
      },
    },
    plan: {
      /**
       * Get the plan in the Plan view now and after each change, as "plan"
       * events: { key, items, path: [{ t, lat, lon, amsl, agl }], duration, start }
       * or null when there is no plan. Needs plan.check.
       */
      watch: function () {
        return call("plan.watch");
      },
      /**
       * Report findings for the plan with this key, shown in the Plan view's
       * airspace check: [{ level: "block" | "caution" | "info", text, detail?, at?: { lat, lon } }]
       * (at most 50). Findings for a plan that has changed since are dropped:
       * resolves { current: false }. Needs plan.check.
       */
      report: function (key, findings) {
        return call("plan.report", { key: String(key), findings: findings || [] });
      },
    },
    preflight: {
      /**
       * Set its automatic item in the Preflight checklist: { level: "ok" | "bad" | "unknown",
       * value, detail? }, or null to remove it. "bad" counts as not passed (the
       * pilot is asked before arming if that warning is on; nothing is blocked). Needs preflight.item.
       */
      set: function (item) {
        return call("preflight.set", { item: item || null });
      },
    },
    params: {
      /** Values of the shown vehicle's parameters by name (null: it has none). Needs params.propose. */
      get: function (names) {
        return call("params.get", { names: names });
      },
      /**
       * Propose new values ({ NAME: number }) with a short note. The pilot gets a
       * card; Review puts them into the Params page as unsaved edits, and only
       * the pilot's Write sends them. Resolves { id, changes }. Needs params.propose.
       */
      propose: function (values, note) {
        return call("params.propose", { values: values, note: note || "" });
      },
    },
    mission: {
      /** The plan in the Plan view: [{ command, frame, lat, lon, alt, params }]. Needs mission.propose. */
      get: function () {
        return call("mission.get");
      },
      /**
       * Propose a mission: [{ command, lat, lon, alt, frame?, params? }] (MAV_CMD
       * numbers; frame 3 = above home by default). Review puts it into the
       * Plan view as unsaved edits; only the pilot's Write sends it. Needs mission.propose.
       */
      propose: function (items, note) {
        return call("mission.propose", { items: items, note: note || "" });
      },
    },
    flight: {
      /**
       * Fly the drone, only through MavCraft's command gate and supervisor
       * (the same typed plans as the Agent MCP). Needs flight.command, and the
       * pilot's grant per drone on the plugin's page: without one a drone is
       * read only. Simulators only in this version.
       *
       * vehicles(): { vehicles: [{ sysid, name, level, simulator, vehicle,
       * in_job, state, intents_now, not_now }], limits, simulators_only, real_vehicles_allowed }.
       */
      vehicles: function () {
        return call("flight.vehicles");
      },
      /**
       * Start a plan: { purpose?, vehicles: [sysid | name], steps: [{ do: { intent, ... },
       * then_wait_s?, expect? }], envelope?, on_failure? }. Resolves
       * { ok: true, job } or { ok: false, refused: { refusals: [{ step, code, message }] } }.
       * A supervised grant waits for the pilot to approve the job.
       */
      run: function (plan) {
        return call("flight.run", { plan: plan });
      },
      /** One of this plugin's jobs, or null. */
      job: function (id) {
        return call("flight.job", { id: id });
      },
      /** Stop one of this plugin's jobs: its drones hold. */
      abort: function (id) {
        return call("flight.abort", { id: id });
      },
    },
    /** A short pop-up in MavCraft, named after the plugin. level: info | ok | warn | error. Needs notify. */
    notify: function (text, level) {
      return call("notify", { text: String(text), level: level || "info" });
    },
    gadget: {
      /** This gadget's own settings (saved with the layout). Needs gadget. */
      config: function () {
        return call("gadget.config");
      },
      setConfig: function (value) {
        return call("gadget.setConfig", { value: value });
      },
    },
    /**
     * Pick the plugin's own string for MavCraft's language. `table` is
     * { en: {...}, nb: {...} }; English is the fallback. {name} placeholders
     * are filled from `vars`.
     */
    t: function (table, key, vars) {
      var lang = (info && info.lang) || "en";
      var s = (table[lang] && table[lang][key]) || (table[lang.split("-")[0]] && table[lang.split("-")[0]][key]) || (table.en && table.en[key]) || key;
      return String(s).replace(/\{(\w+)\}/g, function (_, n) {
        return vars && vars[n] !== undefined ? vars[n] : "{" + n + "}";
      });
    },
  };

  window.mavcraft = mavcraft;
  var hello = call("hello", { api: API });
  helloId = seq;
  hello.then(
    function (v) {
      info = v;
      applyLook(v.look);
      readyResolve(v);
    },
    function (e) {
      console.error("MavCraft plugin host:", e);
    }
  );
})();
