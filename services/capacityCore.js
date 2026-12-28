'use strict';
// Pure calculation: how many more suits can be promised for a delivery date?
// Nothing here is stored. It is worked out fresh from the settings and the open orders,
// so changing the capacity, an order or a suit is reflected immediately.
//
// A suit due on the 20th can be stitched on any day until the 20th, so days are added up:
//   room up to a date = capacity from today to that date - suits that must be ready by that date
// Taking a suit for an early date also uses up room of every later date, so the room that can
// really be promised is the SMALLEST room of that date and all dates after it.

const HORIZON_DAYS = 730;
const DAY_MS = 86400000;

const isDateKey = (key) => {
    if (typeof key !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return false;
    const date = new Date(`${key}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === key;
};
const toMs = (key) => new Date(`${key}T00:00:00Z`).getTime();
const addDays = (key, n) => new Date(toMs(key) + n * DAY_MS).toISOString().slice(0, 10);
const diffDays = (from, to) => Math.round((toMs(to) - toMs(from)) / DAY_MS);
const round2 = (n) => Math.round(n * 100) / 100;

const isEnabled = (settings) => Number(settings && settings.dailySuits) > 0;

// Suits the shop can stitch on one day: a special period wins over the weekly holiday
const capacityOn = (settings, key) => {
    const special = (settings.specialDates || []).find((s) => key >= s.from && key <= s.to);
    if (special) return Number(special.suitsPerDay) || 0;
    if ((settings.weeklyOff || []).includes(new Date(toMs(key)).getUTCDay())) return 0;
    return Number(settings.dailySuits) || 0;
};

// jobs: [{ due: 'YYYY-MM-DD', units }] = suits not stitched yet. doneToday = units already finished today.
const buildPlan = ({ settings, today, jobs, doneToday = 0 }) => {
    const buffer = Number(settings.readyDaysBefore) || 0;
    // Index of the last day on which a suit due on `key` can be stitched. Late suits must be done today.
    const deadlineIndex = (key) => Math.min(HORIZON_DAYS, Math.max(0, diffDays(today, key) - buffer));

    const load = new Array(HORIZON_DAYS + 1).fill(0);
    jobs.forEach((job) => { load[deadlineIndex(job.due)] += job.units; });

    const slack = [];
    const totals = []; // capacity from today up to each day
    let room = 0;
    let total = 0;
    for (let i = 0; i <= HORIZON_DAYS; i++) {
        const capacity = capacityOn(settings, addDays(today, i));
        room += (i === 0 ? Math.max(0, capacity - doneToday) : capacity) - load[i];
        slack.push(round2(room));
        total += capacity;
        totals.push(round2(total));
    }

    const promisable = [...slack];
    for (let i = HORIZON_DAYS - 1; i >= 0; i--) promisable[i] = Math.min(promisable[i], promisable[i + 1]);

    const freeFor = (key) => Math.max(0, promisable[deadlineIndex(key)]);
    // How many suits more than possible are already promised up to this date
    const overBy = (key) => Math.max(0, -slack[deadlineIndex(key)]);

    // The sum behind the number of a date. If a later date is crowded, free is smaller than capacity - used.
    const explain = (key) => {
        const i = deadlineIndex(key);
        const free = Math.max(0, promisable[i]);
        return { capacity: totals[i], used: round2(totals[i] - slack[i]), free, heldForLater: round2(Math.max(0, slack[i]) - free) };
    };
    // Does a suit due on `due` have to be stitched by the time suits due on `key` are?
    const takesRoomOf = (due, key) => deadlineIndex(due) <= deadlineIndex(key);

    // First open day on which `units` more can be promised
    const nextAvailable = (from, units) => {
        let key = from < today ? today : from;
        for (; diffDays(today, key) <= HORIZON_DAYS; key = addDays(key, 1)) {
            if (capacityOn(settings, key) > 0 && freeFor(key) >= units) return key;
        }
        return null;
    };

    // Worst date, for the "too much is booked" warning
    let overbooked = null;
    slack.forEach((value, i) => {
        if (value < 0 && (!overbooked || -value > overbooked.units)) {
            overbooked = { date: addDays(today, i + (i > 0 ? buffer : 0)), units: -value };
        }
    });

    return { freeFor, overBy, explain, takesRoomOf, nextAvailable, overbooked };
};

module.exports = { HORIZON_DAYS, isDateKey, addDays, diffDays, isEnabled, capacityOn, buildPlan };
