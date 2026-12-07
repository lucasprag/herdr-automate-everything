// The side panel: a home page (every automation, one line each) and a
// history page (every fire and run, newest first), with a run's details.

import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { theme, run, spaces, openOverlay, home, appHome, watchFolder, nextCommand, exec, readTextFile } from "herdr";
import * as cli from "./cli.js";
import { ago, clock, duration, tone, word, when } from "./format.js";

const REFRESH_MS = 15000;
// Another machine's own scheduler: asked less often, and never waited on by
// this Mac's refresh. Which machines run automate-everything: rarer still.
const REMOTE_MS = 60000;
const DISCOVER_MS = 5 * 60 * 1000;
// While a machine has something running: there are no files here to watch for
// its end, so it's asked this often until nothing is.
const RUNNING_MS = 5000;
// After an action on another machine: long enough for a run to have its record.
const SETTLE_MS = 3000;
const INSTALL_MS = 5 * 60 * 1000;
const MOD_DIR = `${appHome()}/mods/automate-everything`;
const OUTPUT_LINES = 400;
const ICON = "mods/automate-everything";
const CHROME = "mods/workspace-chrome";

const STATE_DIR = `${home()}/.local/state/automate-everything`;
const CONFIG_DIR = `${home()}/.config/automate-everything`;

export class Panel {
  init(cx) {
    this.page = "home"; // home | history | run
    this.items = null;
    this.runs = null;
    this.detail = null;
    this.filter = null; // automation name the history is narrowed to
    this.error = null;
    this.scheduler = null;
    this.busy = false;
    this.install = null; // { ok, log } from install.sh's last run
    this.drag = null; // a row being dragged to a new place
    this.heights = new Map(); // row heights by name, for working out where a drag lands
    this.noClickUntil = 0;
    // Machines running automate-everything, by name: { items, runs, status,
    // error, at (last answer), reachable, version, outdated }.
    this.remotes = new Map();
    this.discovered = false; // whether this.remotes has been filled once
    this.source = null; // how this Mac names itself to the machines it sends copies to
    // Self-install: download (or build) the binary, put it in ~/.local/bin,
    // keep the background service (launchd/systemd) running. Cheap when nothing changed.
    this.selfInstall(cx);
    cx.timer.every(INSTALL_MS, (cx) => this.selfInstall(cx));
    this.refresh(cx);
    cx.timer.every(REFRESH_MS, (cx) => this.refresh(cx));
    this.discover(cx);
    cx.timer.every(DISCOVER_MS, (cx) => this.discover(cx));
    cx.timer.every(REMOTE_MS, (cx) => this.refreshRemotes(cx));
    // keys.json: "automate-everything.history", ".home", ".new", ".edit:<name>", ".menu:<name>",
    // ".run:<id>" (each with "@<machine>" for a machine's own automation), ".refresh[:<machine>]".
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        // `<name>@<machine>` for an entry another machine schedules ("@" is never in a name).
        const [name, rest] = c.split(":");
        const [arg, on = null] = (rest ?? "").split("@");
        if (name === "history" || name === "home") this.go(name, cx, { filter: arg || null });
        else if (name === "new") openOverlay(editSpec(null));
        else if (name === "edit" && arg) openOverlay(editSpec(arg, on));
        else if (name === "run" && arg) this.openRun(arg, cx, on);
        // From the popups and the form after a change: `refresh:<machine>`, or this Mac's list.
        else if (name === "refresh") arg ? this.refreshRemote(arg, cx) : this.refresh(cx);
        else if (name === "menu" && arg) {
          const item = this.allItems().find((i) => i.name === arg && (i.on ?? null) === on);
          if (item) openOverlay(menuSpec(item));
        }
      }
    });
    for (const dir of [STATE_DIR, CONFIG_DIR]) {
      cx.spawn(async (cx) => {
        for (;;) {
          try {
            await watchFolder(dir);
          } catch {
            return; // not there yet; the timer still refreshes
          }
          this.refresh(cx);
        }
      });
    }
  }

  selfInstall(cx) {
    cx.spawn(async () => {
      try {
        // Detached: a first build can take longer than exec allows.
        await exec("/bin/sh", ["-c", `mkdir -p '${MOD_DIR}/.target' && nohup '${MOD_DIR}/install.sh' > '${MOD_DIR}/.target/install.log' 2>&1 &`]);
      } catch {}
    });
  }

  async readInstall() {
    const status = (await readTextFile(`${MOD_DIR}/.target/install.status`))?.trim();
    const log = (await readTextFile(`${MOD_DIR}/.target/install.log`)) ?? "";
    this.install = status == null ? null : { ok: status === "0", log: log.trim().split("\n").slice(-3).join(" ") };
  }

  refresh(cx) {
    if (this.busy) {
      this.again = true;
      return;
    }
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        do {
          this.again = false;
          await this.readInstall().catch(() => {});
          const [items, st] = await Promise.all([cli.list(), cli.status()]);
          this.items = items;
          this.scheduler = st;
          this.source = st.source_id ?? null;
          if (this.page !== "home") this.runs = await cli.history();
          if (this.page === "run" && this.detail && !this.detail.on) this.detail = await cli.show(this.detail.id);
          this.error = null;
        } while (this.again);
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.busy = false;
      cx.notify();
    });
  }

  // ---- other machines ---------------------------------------------------
  // An automation defined here can run on machines running automate-everything
  // (`runs_on`): each gets a copy and fires it itself. The panel shows one
  // line per automation defined here, with its copies' state folded in, plus
  // the automations a machine has in its own config ("defined on lab").

  // Which machines run automate-everything (the CLI remembers ones seen
  // before, so an offline one still shows, as unreachable).
  discover(cx) {
    cx.spawn(async (cx) => {
      let ms;
      try {
        ms = await cli.machines(true);
      } catch {
        this.discovered = true;
        return; // no hc: this Mac only
      }
      this.discovered = true;
      const found = new Set();
      for (const m of ms) {
        const ae = m.automate_everything;
        if (!ae?.installed) continue;
        found.add(m.name);
        const r = this.remotes.get(m.name) ?? { items: null, runs: null, error: null, at: null };
        r.version = ae.version;
        r.outdated = (ae.protocol ?? 0) < cli.PROTOCOL;
        r.seenAt = ae.seen_at;
        if (ae.reachable === false) {
          r.reachable = false;
          r.error ??= `${m.state ?? "unreachable"}`;
        }
        const fresh = !this.remotes.has(m.name);
        this.remotes.set(m.name, r);
        if (fresh) this.refreshRemote(m.name, cx);
      }
      for (const name of [...this.remotes.keys()]) if (!found.has(name)) this.remotes.delete(name);
      cx.notify();
    });
  }

  refreshRemotes(cx) {
    for (const name of this.remotes.keys()) this.refreshRemote(name, cx);
  }

  // One machine's list (and history off the home page). Its last answer
  // stays on screen while this runs or when it fails.
  refreshRemote(name, cx) {
    const r = this.remotes.get(name);
    if (!r || r.outdated) return;
    if (r.busy) {
      r.again = true;
      return;
    }
    r.busy = true;
    cx.spawn(async (cx) => {
      do {
        r.again = false;
        try {
          const [items, status] = await Promise.all([cli.list(name), cli.status(name)]);
          r.items = items.map((i) => ({ ...i, on: name }));
          r.status = status;
          if (this.page !== "home") r.runs = (await cli.history(200, name)).map((x) => ({ ...x, on: name }));
          if (this.page === "run" && this.detail?.on === name) this.detail = { ...(await cli.show(this.detail.id, name)), on: name };
          r.error = null;
          r.reachable = true;
          r.at = new Date().toISOString();
        } catch (e) {
          r.error = String(e?.message ?? e);
          r.reachable = false;
        }
      } while (r.again);
      r.busy = false;
      // Something running there: look again soon, so its end shows when it happens.
      // Not while it's unreachable: its last answer may still show a run.
      if (!r.soon && r.reachable && r.items?.some((i) => i.status === "running")) {
        r.soon = true;
        cx.timer.after(RUNNING_MS, (cx) => {
          r.soon = false;
          this.refreshRemote(name, cx);
        });
      }
      cx.notify();
    });
  }

  // Every line on screen: this Mac's automations, then those another machine
  // defines itself (not the copies this Mac sent it).
  allItems() {
    return [...(this.items ?? []), ...this.foreign()];
  }

  foreign() {
    return [...this.remotes.values()].flatMap((r) => (r.items ?? []).filter((i) => !this.isCopy(i)));
  }

  isCopy(i) {
    return Boolean(i.origin && i.origin === this.source);
  }

  // Where an automation defined here runs, each with its state there:
  // { place: "local" | machine, item (that place's list entry), problem }.
  placesOf(item) {
    return (item.runs_on ?? ["local"]).map((place) => {
      if (place === "local") return { place, item };
      const r = this.remotes.get(place);
      const copy = r?.items?.find((i) => i.name === item.name && this.isCopy(i));
      const problem = !this.discovered ? null : !r
        ? `${place} doesn't run automate-everything, so it can't run this`
        : r.outdated
          ? `automate-everything on ${place} is too old to run this: update it there`
          : r.reachable === false
            ? `${place} is unreachable: it runs this from the last copy it got`
            : this.scheduler?.sent?.[place]?.error ? `Couldn't send ${place} the latest copy: ${this.scheduler.sent[place].error}`
            : r.items && !copy ? `Not on ${place} yet: it's sent within a minute`
              : copy?.error ? `Can't run on ${place}: ${copy.error}` : null;
      return { place, item: copy ?? null, problem };
    });
  }

  // This Mac's runs and every machine's, newest first.
  allRuns() {
    if (this.runs === null) return null;
    const runs = [...this.runs, ...[...this.remotes.values()].flatMap((r) => r.runs ?? [])];
    return runs.sort((a, b) => Date.parse(when(b)) - Date.parse(when(a)));
  }

  go(page, cx, extra = {}) {
    Object.assign(this, { page, ...extra });
    cx.notify();
    this.refresh(cx);
    if (page !== "home") this.refreshRemotes(cx);
  }

  openRun(id, cx, on = null) {
    cx.spawn(async (cx) => {
      try {
        this.detail = { ...(await cli.show(id, on)), on };
        this.page = "run";
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      cx.notify();
    });
  }

  iconButton(t, id, icon, onClick, opts = {}) {
    const el = div().id(id).size(26).flex_none().flex().items_center().justify_center().text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click(onClick);
    const glyph = svg(icon).size(opts.size ?? 14);
    return el.child(opts.spin ? glyph.spin(900) : glyph);
  }

  header(t, cx) {
    const back = (to) => this.iconButton(t, "ae-back", `${CHROME}/chevron-left.svg`, (_e, cx) => this.go(to, cx));
    const bar = h_flex().h(42).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border);
    const spin = this.busy || [...this.remotes.values()].some((r) => r.busy);
    const refresh = this.iconButton(t, "ae-refresh", `${ICON}/refresh.svg`, (_e, cx) => { this.refresh(cx); this.refreshRemotes(cx); }, { spin, size: 13 });
    if (this.page === "home") {
      const items = this.allItems();
      const running = items.filter((i) => i.status === "running").length;
      return bar.pl(14)
        .child(div().font_semibold().text_color(t.foreground).child("Automations"))
        .when(this.items !== null, (el) => el.child(div().text_size(11.5).text_color(t.dim)
          .child(`${items.length}${running ? ` · ${running} running` : ""}`)))
        .child(div().flex_1())
        .child(this.iconButton(t, "ae-new", `${CHROME}/plus.svg`, () => openOverlay(editSpec(null))))
        .child(h_flex().id("ae-history").h(26).px(8).gap(5).flex_none().items_center().text_size(12).text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.go("history", cx, { filter: null }))
          .child(svg(`${CHROME}/clock.svg`).size(13)).child("History"))
        .child(refresh);
    }
    if (this.page === "history") {
      return bar
        .child(back("home"))
        .child(div().font_semibold().text_color(t.foreground).child("History"))
        .when(Boolean(this.filter), (el) => el.child(h_flex().id("ae-filter").h(22).px(7).gap(5).items_center()
          .border_1().border_color(t.border).text_size(11.5).text_color(t.muted)
          .hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => { this.filter = null; cx.notify(); })
          .child(this.filter).child(svg(`${CHROME}/x.svg`).size(10))))
        .child(div().flex_1())
        .child(refresh);
    }
    const r = this.detail;
    return bar
      .child(back("history"))
      .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child(r?.automation ?? "Run"))
      .child(refresh);
  }

  banner(t) {
    const notRunning = this.scheduler && !this.scheduler.scheduler_running;
    const text = this.error
      ?? this.actionError
      ?? (this.install && !this.install.ok ? `Couldn't install the scheduler: ${this.install.log} (see mods/automate-everything/.target/install.log)` : null)
      ?? (notRunning ? "Starting the scheduler…" : null);
    if (!text) return null;
    return div().px(14).py(7).flex_none().text_size(11.5).text_color(t.blocked).border_b(1).border_color(t.border).child(text);
  }

  // ---- home -------------------------------------------------------------

  statusOf(item) {
    if (item.live?.status === "blocked") return "blocked";
    return item.status; // active | paused | running | invalid
  }

  mark(t, status) {
    if (status === "running") return svg(`${CHROME}/spinner.svg`).size(12).flex_none().text_color(t.working).spin(900);
    const color = status === "active" ? t.done : tone(t, status);
    return div().size(12).flex_none().flex().items_center().justify_center()
      .child(div().size(7).rounded(4).when(status === "paused", (el) => el.border_1().border_color(color)).when(status !== "paused", (el) => el.bg(color)));
  }

  // The handle an automation is dragged by. The press stays here, so the
  // line's own click (open its history) never fires from it.
  grip(t, name, dragged) {
    return div().id(`ae-grip-${name}`).w(12).h(20).flex_none().flex().items_center().justify_center()
      .text_color(dragged ? t.foreground : t.dim)
      .when(dragged, (el) => el.cursor_grabbing())
      .when(!dragged, (el) => el.cursor_grab().hover((s) => s.text_color(t.foreground)))
      .tooltip("Drag to reorder")
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        this.pressRow(name, e);
      })
      // Released on the handle itself: the list never hears it, so finish here.
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (this.drag?.moved) this.drop(cx);
        else this.drag = null;
      })
      .child(svg(`${ICON}/grip.svg`).size(12));
  }

  // A small icon button on an automation's line. `onClick` null draws it
  // dimmed and inert; `on` draws it pressed (the pause button while paused).
  rowButton(t, id, icon, size, tip, onClick, opts = {}) {
    const el = div().id(id).size(22).flex_none().flex().items_center().justify_center().tooltip(tip)
      .text_color(opts.on ? t.accent : t.dim)
      .when(Boolean(opts.on), (el) => el.bg(t.selected))
      .on_click((_e, cx) => {
        cx.stop_propagation();
        onClick?.(cx);
      })
      // A press on a button is never the start of a drag.
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(svg(`${ICON}/${icon}`).size(size));
    return onClick
      ? el.when(!this.drag?.moved, (el) => el.cursor_pointer()).hover((s) => s.bg(t.selected).text_color(t.foreground))
      : el.opacity(0.35);
  }

  // Run, pause or resume one automation; the list follows the files changing.
  // On another machine's entry (`on`), that machine is asked again right
  // away and once more a few seconds later, when a run has its record.
  act(name, fn, cx, on = null, also = []) {
    const key = on ? `${name}@${on}` : name;
    this.acting ??= new Set();
    if (this.acting.has(key)) return;
    this.acting.add(key);
    this.actionError = null;
    cx.spawn(async (cx) => {
      try {
        await fn();
      } catch (e) {
        this.actionError = `${on ? `${name} on ${on}` : name}: ${String(e?.message ?? e)}`;
      }
      this.acting.delete(key);
      if (!on) this.refresh(cx);
      // The machines it runs on (or the one that defines it): now, and again
      // once a run there has its record (or a copy has gone out).
      for (const m of new Set([on, ...also].filter(Boolean))) {
        this.refreshRemote(m, cx);
        cx.timer.after(SETTLE_MS, (cx) => this.refreshRemote(m, cx));
      }
    });
  }

  itemRow(t, item) {
    const on = item.on ?? null;
    // Another machine's entry while it can't be reached: shown as last known, inert.
    const offline = Boolean(on && this.remotes.get(on)?.reachable === false);
    const key = on ? `${item.name}@${on}` : item.name;
    // Defined here: its state wherever it runs, folded into one line.
    const places = on ? [] : this.placesOf(item);
    const machines = places.map((p) => p.place).filter((p) => p !== "local");
    const states = [item, ...places.filter((p) => p.place !== "local").map((p) => p.item).filter(Boolean)];
    const running = states.some((i) => i.status === "running");
    const status = running ? "running" : this.statusOf(item);
    // The newest last run, wherever it was.
    const lasts = states.map((i) => i.last && { ...i.last, at: i.on }).filter(Boolean);
    const last = lasts.sort((a, b) => Date.parse(when(b)) - Date.parse(when(a)))[0];
    const lastText = last ? `${word(last.status)} ${ago(when(last))}${last.at && machines.length ? ` on ${last.at}` : ""}` : "never ran";
    const next = item.next && status !== "paused" ? `next ${clock(item.next)}` : "";
    const dragged = Boolean(!on && this.drag?.moved && this.drag.name === item.name);
    const label = (p) => (p === "local" ? "This Mac" : p);
    const where = on
      ? ` · defined on ${on}`
      : item.machine ? ` on ${item.machine}` : machines.length ? ` · ${places.map((p) => label(p.place)).join(" + ")}` : "";
    const problems = places.map((p) => p.problem).filter(Boolean);
    const others = item.status === "invalid" ? [] : (this.twins().get(item.name) ?? []).filter((w) => w !== (on ?? "this Mac"));
    return v_flex().id(`ae-item-${key}`).pl(6).pr(16).py(8).gap(3).flex_none()
      .when(offline, (el) => el.opacity(0.55))
      // Mid-drag the list's grabbing cursor shows over every line.
      .when(!this.drag?.moved, (el) => el.cursor_pointer())
      .border_b(1).border_color(t.border)
      .when(dragged, (el) => el.bg(t.selected))
      .when(!this.drag?.moved, (el) => el.hover((s) => s.bg(t.hover)))
      .when(!on, (el) => el.on_size_change((size) => this.heights.set(item.name, size.height)))
      .on_click((_e, cx) => {
        if (this.drag?.moved || Date.now() < this.noClickUntil) return;
        this.go("history", cx, { filter: item.name });
      })
      .child(h_flex().gap(8).items_center()
        // Reordering is within this Mac's list; another machine's lines get a blank handle.
        .child(h_flex().gap(4).flex_none().items_center()
          .child(on ? div().w(12).flex_none() : this.grip(t, item.name, dragged)).child(this.mark(t, status)))
        .child(div().flex_1().min_w(0).truncate().text_size(12.8).text_color(t.foreground).child(item.name))
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child(next))
        .children(status === "invalid" ? [] : [
          this.rowButton(t, `ae-run-now-${key}`, "play.svg", 11,
            status === "running" ? "Running" : on ? `Run now on ${on}` : places.length > 1 ? `Run now on ${places.map((p) => label(p.place)).join(" and ")}` : machines.length ? `Run now on ${machines[0]}` : "Run now",
            status === "running" || offline ? null : (cx) => this.act(item.name, () => cli.runNow(item.name, on), cx, on, machines)),
          this.rowButton(t, `ae-pause-${key}`, "pause.svg", 11,
            item.paused ? "Paused: click to resume" : "Pause",
            offline ? null : (cx) => this.act(item.name, () => (item.paused ? cli.resume : cli.pause)(item.name, on), cx, on, machines),
            { on: item.paused }),
        ])
        .child(this.rowButton(t, `ae-more-${key}`, "dots.svg", 14, "Edit or delete",
          offline ? null : () => openOverlay(menuSpec(item)))))
      .child(h_flex().pl(36).gap(6).items_center().text_size(11.5)
        .child(div().flex_none().text_color(tone(t, status)).child(status))
        .child(div().flex_none().text_color(t.dim).child(`· ${item.kind ?? "?"}${where} ·`))
        .child(div().flex_1().min_w(0).truncate().text_color(last ? tone(t, last.status) : t.dim).child(lastText)))
      .when(Boolean(item.error), (el) => el.child(div().pl(36).text_size(11.5).text_color(t.blocked).child(item.error)))
      .children(problems.map((p) => div().pl(36).text_size(11.5).text_color(t.blocked).child(p)))
      .when(others.length > 0, (el) => el.child(div().pl(36).text_size(11.5).text_color(t.blocked)
        .child(on
          ? `Also defined on this Mac: both fire. Delete the one you don't want.`
          : `Also defined on ${others.join(", ")}: both fire. Delete the one you don't want.`)));
  }

  // A line about a machine whose entries are in the list, only when
  // something's wrong with it: they're shown as last known meanwhile.
  remoteNotices(t) {
    const out = [];
    for (const [name, r] of this.remotes) {
      const note = r.outdated
        ? `${name}: automate-everything ${r.version ?? "?"} there is too old to manage from here; update it`
        : r.reachable === false
          ? `${name} is unreachable${r.at || r.seenAt ? ` (last seen ${ago(r.at ?? r.seenAt)})` : ""}: its automations show as last known`
          : r.status && !r.status.scheduler_running ? `${name}'s scheduler isn't running` : null;
      if (note) out.push(div().id(`ae-remote-${name}`).px(14).py(7).flex_none().text_size(11.5).text_color(t.blocked)
        .border_b(1).border_color(t.border).tooltip(r.error ?? "").child(note));
    }
    return out;
  }

  // Names in more than one scheduler's config: each one fires.
  twins() {
    const seen = new Map();
    // An invalid entry never fires, so it doesn't count.
    for (const i of this.allItems().filter((i) => i.status !== "invalid")) seen.set(i.name, [...(seen.get(i.name) ?? []), i.on ?? "this Mac"]);
    return seen;
  }

  home(t) {
    if (this.items === null) return div().px(14).py(10).text_size(12).text_color(t.dim).child(this.error ? "" : "Loading…");
    if (!this.items.length && !this.remotes.size) {
      return v_flex().px(16).py(14).gap(6).text_size(12).text_color(t.dim)
        .child("No automations yet.")
        .child("Add one with + or in ~/.config/automate-everything/automations.toml.");
    }
    return v_flex().id("ae-list").flex_1().min_h(0).overflow_y_scrollbar()
      .when(Boolean(this.drag?.moved), (el) => el.cursor_grabbing())
      .on_mouse_move((e, cx) => this.dragTo(e, cx))
      .on_mouse_up("left", (_e, cx) => this.drop(cx))
      // Nothing reports a release outside the list, so leaving it cancels.
      .on_hover((hovered, cx) => {
        if (!hovered && this.drag) {
          this.drag = null;
          cx.notify();
        }
      })
      // One list: the automations defined here (reorderable), then those a machine defines itself.
      .children(this.remoteNotices(t))
      .children(this.ordered().map((i) => this.itemRow(t, i)))
      .children(this.foreign().map((i) => this.itemRow(t, i)));
  }

  // ---- dragging to reorder ---------------------------------------------
  // A press on a line's handle arms a drag; moving 4px starts it. The list shows the
  // new order live, and the release writes it with `automate-everything move`.

  pressRow(name, e) {
    const from = this.items?.findIndex((i) => i.name === name) ?? -1;
    const height = this.heights.get(name);
    if (from < 0 || !height) return;
    const above = this.items.slice(0, from).reduce((sum, i) => sum + (this.heights.get(i.name) ?? height), 0);
    this.drag = { name, from, to: from, startY: e.position.y, rowTop: above, height, moved: false };
  }

  dragTo(e, cx) {
    const d = this.drag;
    if (!d) return;
    const dy = e.position.y - d.startY;
    if (!d.moved && Math.abs(dy) < 4) return;
    const first = !d.moved;
    d.moved = true;
    // The dragged row's middle, in list coordinates, against the middles of
    // the other rows laid out without it.
    const middle = d.rowTop + d.height / 2 + dy;
    let y = 0;
    let to = 0;
    for (const i of this.items) {
      if (i.name === d.name) continue;
      const h = this.heights.get(i.name) ?? d.height;
      if (y + h / 2 < middle) to++;
      y += h;
    }
    if (first || to !== d.to) {
      d.to = to;
      cx.notify();
    }
  }

  drop(cx) {
    const d = this.drag;
    this.drag = null;
    if (!d?.moved) return;
    this.noClickUntil = Date.now() + 300;
    const from = this.items.findIndex((i) => i.name === d.name);
    if (from >= 0 && d.to !== from) {
      this.items = this.ordered({ ...d, from });
      this.act(d.name, () => cli.move(d.name, d.to + 1), cx);
    }
    cx.notify();
  }

  // The items in the order on screen: mid-drag, the dragged one at its new place.
  ordered(d = this.drag) {
    if (!d?.moved || !this.items) return this.items ?? [];
    const rest = this.items.filter((i) => i.name !== d.name);
    const item = this.items.find((i) => i.name === d.name);
    if (!item) return this.items;
    rest.splice(d.to, 0, item);
    return rest;
  }

  // ---- history ----------------------------------------------------------

  runRow(t, r) {
    const bits = [r.trigger, r.kind, r.machine ? `on ${r.machine}` : r.on && `on ${r.on}`];
    if (r.duration_ms != null) bits.push(duration(r.duration_ms));
    if (r.missed_fires > 1) bits.push(`${r.missed_fires} fires`);
    if (r.caught_up) bits.push(`caught up ${r.caught_up}`);
    return v_flex().id(`ae-run-${r.id}${r.on ? `@${r.on}` : ""}`).px(16).py(7).gap(2).flex_none().cursor_pointer()
      .border_b(1).border_color(t.border)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.openRun(r.id, cx, r.on ?? null))
      .child(h_flex().gap(8).items_center()
        .child(this.mark(t, r.status === "running" ? "running" : r.status === "blocked" ? "blocked" : r.status))
        .child(div().flex_1().min_w(0).truncate().text_size(12.8).text_color(t.foreground).child(r.automation))
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child(clock(when(r)))))
      .child(h_flex().pl(20).gap(6).text_size(11.5)
        .child(div().flex_none().text_color(tone(t, r.status)).child(word(r.status)))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`· ${bits.filter(Boolean).join(" · ")}`)));
  }

  history(t) {
    const all = this.allRuns();
    if (all === null) return div().px(14).py(10).text_size(12).text_color(t.dim).child("Loading…");
    const runs = this.filter ? all.filter((r) => r.automation === this.filter) : all;
    if (!runs.length) return div().px(16).py(14).text_size(12).text_color(t.dim).child("Nothing has fired yet.");
    return v_flex().id("ae-runs").flex_1().min_h(0).overflow_y_scrollbar().children(runs.map((r) => this.runRow(t, r)));
  }

  // ---- one run ------------------------------------------------------------

  field(t, label, value, color) {
    if (value == null || value === "") return null;
    return h_flex().gap(10).items_start().text_size(12)
      .child(div().w(84).flex_none().text_color(t.dim).child(label))
      .child(div().flex_1().min_w(0).text_color(color ?? t.foreground).child(String(value)));
  }

  block(t, title, text) {
    if (!text || !String(text).trim()) return null;
    let lines = String(text).replace(/\s+$/, "").split("\n");
    const cut = lines.length > OUTPUT_LINES ? lines.length - OUTPUT_LINES : 0;
    if (cut) lines = lines.slice(cut);
    return v_flex().gap(4)
      .child(div().text_size(11.5).font_medium().text_color(t.muted).child(cut ? `${title} (last ${OUTPUT_LINES} lines)` : title))
      .child(v_flex().p(8).bg(t.background).border_1().border_color(t.border)
        .font_family("JetBrains Mono").text_size(11).text_color(t.foreground)
        .children(lines.map((l, i) => div().id(`ln-${title}-${i}`).min_h(14).child(l || " "))));
  }

  detailView(t) {
    const r = this.detail;
    if (!r) return null;
    const a = r.agent;
    const p = r.precheck;
    const spaceOpen = a?.space_id && spaces().some((s) => s.id === a.space_id);
    const exit = r.exit_code != null ? String(r.exit_code) : r.signal != null ? `signal ${r.signal}` : null;
    return v_flex().id("ae-detail").flex_1().min_h(0).overflow_y_scrollbar().px(16).py(12).gap(12)
      .child(v_flex().gap(5).children([
        this.field(t, "Status", word(r.status), tone(t, r.status)),
        this.field(t, "Trigger", r.trigger),
        this.field(t, "Machine", r.machine ?? r.on),
        this.field(t, "Scheduled", r.scheduled_for && new Date(r.scheduled_for).toLocaleString()),
        this.field(t, "Missed", r.missed_fires && `${r.missed_fires} fire(s), from ${new Date(r.first_missed).toLocaleString()}`),
        this.field(t, "Caught up", r.caught_up && `${r.caught_up} earlier fire(s)`),
        this.field(t, "Started", r.started_at && new Date(r.started_at).toLocaleString()),
        this.field(t, "Finished", r.finished_at && new Date(r.finished_at).toLocaleString()),
        this.field(t, "Duration", duration(r.duration_ms)),
        this.field(t, "Exit", exit),
        this.field(t, "Timed out", r.timed_out ? "yes" : null, t.blocked),
        this.field(t, "Note", r.note),
        this.field(t, "Agent", a && `${a.agent} in ${a.cwd.replace(home(), "~")}`),
        this.field(t, "Space", a?.space_name && `${a.space_name}${a.space_created ? "" : " (shared)"}`),
        this.field(t, "Closed", a?.closed),
        this.field(t, "Worktree", a?.worktree_cleanup ?? a?.worktree?.replace(home(), "~")),
      ].filter(Boolean)))
      .when(Boolean(spaceOpen), (el) => el.child(h_flex().child(h_flex().id("ae-goto").h(28).px(12).items_center()
        .bg(t.solid).text_color(t.solid_foreground).text_size(12).cursor_pointer().hover((s) => s.opacity(0.88))
        .on_click(() => run("space.select", { id: a.space_id }))
        .child(r.status === "blocked" ? "Go to its space (it needs you)" : "Go to its space"))))
      .when(Boolean(p), (el) => el.child(v_flex().gap(6).children([
        div().text_size(12).font_semibold().text_color(t.foreground).child("Precheck"),
        this.field(t, "Command", p.command),
        this.field(t, "Exit", p.exit_code != null ? String(p.exit_code) : p.signal != null ? `signal ${p.signal}` : "none",
          p.exit_code === 0 ? t.done : t.blocked),
        this.field(t, "Timed out", p.timed_out ? "yes" : null, t.blocked),
        this.field(t, "Duration", duration(p.duration_ms)),
        this.block(t, "precheck stdout", p.stdout),
        this.block(t, "precheck stderr", p.stderr),
      ].filter(Boolean))))
      .children([
        this.block(t, "stdout", r.output?.stdout),
        this.block(t, "stderr", r.output?.stderr),
        this.block(t, "agent output", r.output?.agent),
      ].filter(Boolean));
  }

  render(cx) {
    const t = theme();
    const body = this.page === "home" ? this.home(t) : this.page === "history" ? this.history(t) : this.detailView(t);
    return v_flex().id("ae-root").size_full().min_h(0).bg(t.chrome).overflow_hidden().text_size(13)
      .children([this.header(t, cx), this.banner(t), body].filter(Boolean));
  }
}

function menuSpec(item) {
  return { frame: "none", mod: "automate-everything", kind: "popup", width: 180,
    props: { view: "menu", name: item.name, on: item.on ?? null } };
}

// `on`: the machine whose scheduler holds the entry; null for this Mac.
export function editSpec(name, on = null) {
  return { frame: "none", mod: "automate-everything", kind: "dialog", width: 640, height: 0.86,
    props: { view: "edit", name, on } };
}
