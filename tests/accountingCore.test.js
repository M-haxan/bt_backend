'use strict';
const { computeState, allocateDues, buildStatement, round2 } = require('../services/accountingCore');

describe('accountingCore unit tests', () => {
    test('S1: Order A bill 5000, advance 1000; deliver, bill received 2000; then settle 2000', () => {
        const customer = { _id: 'c1', legacyBalance: 0 };
        const orderA = { _id: 'oA', netAmount: 5000, status: 'Delivered', deliveredAt: new Date('2026-01-02T10:00:00Z') };
        const payments = [
            { _id: 'p1', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 1000, status: 'active', date: new Date('2026-01-01T10:00:00Z'), seq: 1 },
            { _id: 'p2', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 2000, status: 'active', date: new Date('2026-01-02T10:00:00Z'), seq: 2 }
        ];

        let state = computeState({ customer, orders: [orderA], payments });
        expect(state.orders[0].paidAmount).toBe(3000);
        expect(state.orders[0].balanceAmount).toBe(2000);
        expect(state.khataBalance).toBe(2000);

        // Then settle 2000
        const alloc = allocateDues(2000, state);
        expect(alloc.allocations).toEqual([{ applyTo: 'order', orderId: 'oA', amount: 2000 }]);
        expect(alloc.leftover).toBe(0);

        payments.push({ _id: 'p3', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 2000, status: 'active', date: new Date('2026-01-03T10:00:00Z'), seq: 3 });
        state = computeState({ customer, orders: [orderA], payments });
        expect(state.orders[0].paidAmount).toBe(5000);
        expect(state.orders[0].balanceAmount).toBe(0);
        expect(state.khataBalance).toBe(0);
    });

    test('S2: A as in S1 (khata 2000). Book B bill 4000 advance 1000. Deliver B with dues 2000, bill 1000', () => {
        const customer = { _id: 'c1', legacyBalance: 0 };
        const orderA = { _id: 'oA', netAmount: 5000, status: 'Delivered', deliveredAt: new Date('2026-01-02T10:00:00Z') };
        const orderB = { _id: 'oB', netAmount: 4000, status: 'Delivered', deliveredAt: new Date('2026-01-05T10:00:00Z') };
        const payments = [
            { _id: 'p1', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 1000, status: 'active', date: new Date('2026-01-01T10:00:00Z'), seq: 1 },
            { _id: 'p2', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 2000, status: 'active', date: new Date('2026-01-02T10:00:00Z'), seq: 2 },
            { _id: 'p3', kind: 'receipt', applyTo: 'order', order: 'oB', amount: 1000, status: 'active', date: new Date('2026-01-04T10:00:00Z'), seq: 3 },
            // Deliver B with dues 2000 (pays A) and bill 1000 (pays B)
            { _id: 'p4', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 2000, status: 'active', date: new Date('2026-01-05T10:00:00Z'), seq: 4 },
            { _id: 'p5', kind: 'receipt', applyTo: 'order', order: 'oB', amount: 1000, status: 'active', date: new Date('2026-01-05T10:00:00Z'), seq: 5 }
        ];

        const state = computeState({ customer, orders: [orderA, orderB], payments });
        const a = state.orders.find((o) => o.orderId === 'oA');
        const b = state.orders.find((o) => o.orderId === 'oB');
        expect(a.balanceAmount).toBe(0);
        expect(b.paidAmount).toBe(2000);
        expect(b.balanceAmount).toBe(2000);
        expect(state.khataBalance).toBe(2000);
    });

    test('S3: Same as S2 but B delivered with nothing received', () => {
        const customer = { _id: 'c1', legacyBalance: 0 };
        const orderA = { _id: 'oA', netAmount: 5000, status: 'Delivered', deliveredAt: new Date('2026-01-02T10:00:00Z') };
        const orderB = { _id: 'oB', netAmount: 4000, status: 'Delivered', deliveredAt: new Date('2026-01-05T10:00:00Z') };
        const payments = [
            { _id: 'p1', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 1000, status: 'active', date: new Date('2026-01-01T10:00:00Z'), seq: 1 },
            { _id: 'p2', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 2000, status: 'active', date: new Date('2026-01-02T10:00:00Z'), seq: 2 },
            { _id: 'p3', kind: 'receipt', applyTo: 'order', order: 'oB', amount: 1000, status: 'active', date: new Date('2026-01-04T10:00:00Z'), seq: 3 }
        ];

        const state = computeState({ customer, orders: [orderA, orderB], payments });
        const a = state.orders.find((o) => o.orderId === 'oA');
        const b = state.orders.find((o) => o.orderId === 'oB');
        expect(a.balanceAmount).toBe(2000);
        expect(b.balanceAmount).toBe(3000);
        expect(state.khataBalance).toBe(5000);
    });

    test('S4: Order bill 1000, deliver with bill received 1500. Then order 2000, deliver with credit 500 + bill 1500', () => {
        const customer = { _id: 'c1', legacyBalance: 0 };
        const order1 = { _id: 'o1', netAmount: 1000, status: 'Delivered', deliveredAt: new Date('2026-01-01T10:00:00Z') };
        const payments1 = [
            { _id: 'p1', kind: 'receipt', applyTo: 'order', order: 'o1', amount: 1000, status: 'active', date: new Date('2026-01-01T10:00:00Z'), seq: 1 },
            { _id: 'p2', kind: 'receipt', applyTo: 'credit', amount: 500, status: 'active', date: new Date('2026-01-01T10:00:00Z'), seq: 2 }
        ];
        let state = computeState({ customer, orders: [order1], payments: payments1 });
        expect(state.orders[0].balanceAmount).toBe(0);
        expect(state.credit).toBe(500);
        expect(state.khataBalance).toBe(-500);

        // Second order
        const order2 = { _id: 'o2', netAmount: 2000, status: 'Delivered', deliveredAt: new Date('2026-01-05T10:00:00Z') };
        const payments2 = [
            ...payments1,
            { _id: 'p3', kind: 'credit_applied', applyTo: 'order', order: 'o2', amount: 500, status: 'active', date: new Date('2026-01-05T10:00:00Z'), seq: 3 },
            { _id: 'p4', kind: 'receipt', applyTo: 'order', order: 'o2', amount: 1500, status: 'active', date: new Date('2026-01-05T10:00:00Z'), seq: 4 }
        ];
        state = computeState({ customer, orders: [order1, order2], payments: payments2 });
        const o2State = state.orders.find((o) => o.orderId === 'o2');
        expect(o2State.balanceAmount).toBe(0);
        expect(state.credit).toBe(0);
        expect(state.khataBalance).toBe(0);
    });

    test('S5: A bill 3000 paid 1000 (balance 2000); B bill 2000 paid 500 (balance 1500); settle 2500', () => {
        const customer = { _id: 'c1', legacyBalance: 0 };
        const orderA = { _id: 'oA', netAmount: 3000, status: 'Delivered', deliveredAt: new Date('2026-01-01T10:00:00Z') };
        const orderB = { _id: 'oB', netAmount: 2000, status: 'Delivered', deliveredAt: new Date('2026-01-02T10:00:00Z') };
        const basePayments = [
            { _id: 'p1', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 1000, status: 'active', date: new Date('2026-01-01T10:00:00Z'), seq: 1 },
            { _id: 'p2', kind: 'receipt', applyTo: 'order', order: 'oB', amount: 500, status: 'active', date: new Date('2026-01-02T10:00:00Z'), seq: 2 }
        ];

        let state = computeState({ customer, orders: [orderA, orderB], payments: basePayments });
        const alloc = allocateDues(2500, state);
        expect(alloc.allocations).toEqual([
            { applyTo: 'order', orderId: 'oA', amount: 2000 },
            { applyTo: 'order', orderId: 'oB', amount: 500 }
        ]);

        const payments2 = [
            ...basePayments,
            { _id: 'p3', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 2000, status: 'active', date: new Date('2026-01-03T10:00:00Z'), seq: 3 },
            { _id: 'p4', kind: 'receipt', applyTo: 'order', order: 'oB', amount: 500, status: 'active', date: new Date('2026-01-03T10:00:00Z'), seq: 4 }
        ];
        state = computeState({ customer, orders: [orderA, orderB], payments: payments2 });
        const a = state.orders.find((o) => o.orderId === 'oA');
        const b = state.orders.find((o) => o.orderId === 'oB');
        expect(a.balanceAmount).toBe(0);
        expect(b.balanceAmount).toBe(1000);
        expect(state.khataBalance).toBe(1000);

        // Then settle 5000 with B preferred
        const alloc2 = allocateDues(5000, state, { preferOrderId: 'oB' });
        expect(alloc2.allocations).toEqual([{ applyTo: 'order', orderId: 'oB', amount: 1000 }]);
        expect(alloc2.leftover).toBe(4000);

        const payments3 = [
            ...payments2,
            { _id: 'p5', kind: 'receipt', applyTo: 'order', order: 'oB', amount: 1000, status: 'active', date: new Date('2026-01-04T10:00:00Z'), seq: 5 },
            { _id: 'p6', kind: 'receipt', applyTo: 'credit', amount: 4000, status: 'active', date: new Date('2026-01-04T10:00:00Z'), seq: 6 }
        ];
        state = computeState({ customer, orders: [orderA, orderB], payments: payments3 });
        const bAfter = state.orders.find((o) => o.orderId === 'oB');
        expect(bAfter.balanceAmount).toBe(0);
        expect(state.credit).toBe(4000);
        expect(state.khataBalance).toBe(-4000);
    });

    test('S6: A balance 2000 (older), B balance 1500; settle 1500 with B preferred', () => {
        const customer = { _id: 'c1', legacyBalance: 0 };
        const orderA = { _id: 'oA', netAmount: 2000, status: 'Delivered', deliveredAt: new Date('2026-01-01T10:00:00Z') };
        const orderB = { _id: 'oB', netAmount: 1500, status: 'Delivered', deliveredAt: new Date('2026-01-02T10:00:00Z') };
        const state = computeState({ customer, orders: [orderA, orderB], payments: [] });

        const alloc = allocateDues(1500, state, { preferOrderId: 'oB' });
        expect(alloc.allocations).toEqual([{ applyTo: 'order', orderId: 'oB', amount: 1500 }]);
        expect(alloc.leftover).toBe(0);

        const payments = [{ _id: 'p1', kind: 'receipt', applyTo: 'order', order: 'oB', amount: 1500, status: 'active', date: new Date(), seq: 1 }];
        const after = computeState({ customer, orders: [orderA, orderB], payments });
        const a = after.orders.find((o) => o.orderId === 'oA');
        const b = after.orders.find((o) => o.orderId === 'oB');
        expect(b.balanceAmount).toBe(0);
        expect(a.balanceAmount).toBe(2000);
    });

    test('S7: legacyBalance 1000; order A bill 2000; deliver with dues 1000, bill 500', () => {
        const customer = { _id: 'c1', legacyBalance: 1000 };
        const orderA = { _id: 'oA', netAmount: 2000, status: 'Delivered', deliveredAt: new Date('2026-01-02T10:00:00Z') };
        const payments = [
            { _id: 'p1', kind: 'receipt', applyTo: 'opening', amount: 1000, status: 'active', date: new Date('2026-01-02T10:00:00Z'), seq: 1 },
            { _id: 'p2', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 500, status: 'active', date: new Date('2026-01-02T10:00:00Z'), seq: 2 }
        ];

        const state = computeState({ customer, orders: [orderA], payments });
        expect(state.openingDue).toBe(0);
        expect(state.orders[0].balanceAmount).toBe(1500);
        expect(state.khataBalance).toBe(1500);
    });

    test('S8: legacyBalance -700 (credit); order bill 1000; deliver with credit 700, bill 300', () => {
        const customer = { _id: 'c1', legacyBalance: -700 };
        const orderA = { _id: 'oA', netAmount: 1000, status: 'Delivered', deliveredAt: new Date('2026-01-02T10:00:00Z') };
        const payments = [
            { _id: 'p1', kind: 'credit_applied', applyTo: 'order', order: 'oA', amount: 700, status: 'active', date: new Date('2026-01-02T10:00:00Z'), seq: 1 },
            { _id: 'p2', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 300, status: 'active', date: new Date('2026-01-02T10:00:00Z'), seq: 2 }
        ];

        const state = computeState({ customer, orders: [orderA], payments });
        expect(state.orders[0].balanceAmount).toBe(0);
        expect(state.credit).toBe(0);
        expect(state.khataBalance).toBe(0);
    });

    test('S9a: Order bill 3000 advance 1000, cancel with cash refund', () => {
        const customer = { _id: 'c1', legacyBalance: 0 };
        const orderA = { _id: 'oA', netAmount: 3000, status: 'Cancelled' };
        const payments = [
            { _id: 'p1', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 1000, status: 'active', date: new Date('2026-01-01T10:00:00Z'), seq: 1 },
            { _id: 'p2', kind: 'refund', applyTo: 'order', order: 'oA', amount: 1000, status: 'active', date: new Date('2026-01-02T10:00:00Z'), seq: 2 }
        ];

        const state = computeState({ customer, orders: [orderA], payments });
        expect(state.orders[0].paidAmount).toBe(0);
        expect(state.orders[0].balanceAmount).toBe(0);
        expect(state.credit).toBe(0);
        expect(state.khataBalance).toBe(0);
    });

    test('S9b: Order bill 3000 advance 1000, cancel to credit', () => {
        const customer = { _id: 'c1', legacyBalance: 0 };
        const orderA = { _id: 'oA', netAmount: 3000, status: 'Cancelled' };
        const payments = [
            { _id: 'p1', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 1000, status: 'active', date: new Date('2026-01-01T10:00:00Z'), seq: 1 },
            { _id: 'p2', kind: 'credit_created', applyTo: 'order', order: 'oA', amount: 1000, status: 'active', date: new Date('2026-01-02T10:00:00Z'), seq: 2 }
        ];

        const state = computeState({ customer, orders: [orderA], payments });
        expect(state.orders[0].paidAmount).toBe(0);
        expect(state.credit).toBe(1000);
        expect(state.khataBalance).toBe(-1000);
    });

    test('S10: S1 then void the 2000 settlement', () => {
        const customer = { _id: 'c1', legacyBalance: 0 };
        const orderA = { _id: 'oA', netAmount: 5000, status: 'Delivered', deliveredAt: new Date('2026-01-02T10:00:00Z') };
        const payments = [
            { _id: 'p1', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 1000, status: 'active', date: new Date('2026-01-01T10:00:00Z'), seq: 1 },
            { _id: 'p2', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 2000, status: 'active', date: new Date('2026-01-02T10:00:00Z'), seq: 2 },
            { _id: 'p3', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 2000, status: 'voided', date: new Date('2026-01-03T10:00:00Z'), seq: 3 }
        ];

        const state = computeState({ customer, orders: [orderA], payments });
        expect(state.khataBalance).toBe(2000);
        expect(state.orders[0].balanceAmount).toBe(2000);
    });

    test('S11: Order booked with advance, never delivered', () => {
        const customer = { _id: 'c1', legacyBalance: 0 };
        const orderA = { _id: 'oA', netAmount: 5000, status: 'In Progress' };
        const payments = [
            { _id: 'p1', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 1000, status: 'active', date: new Date('2026-01-01T10:00:00Z'), seq: 1 }
        ];

        const state = computeState({ customer, orders: [orderA], payments });
        expect(state.dues).toBe(0);
        expect(state.khataBalance).toBe(0);
    });

    test('S12: Statement of S1 (advance, delivery, delivery payment 2000, settlement 2000)', () => {
        const customer = { _id: 'c1', legacyBalance: 0 };
        const orderA = { _id: 'oA', netAmount: 5000, status: 'Delivered', deliveredAt: new Date('2026-01-02T10:00:00Z') };
        const payments = [
            { _id: 'p1', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 1000, status: 'active', date: new Date('2026-01-01T10:00:00Z'), seq: 1 },
            { _id: 'p2', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 2000, status: 'active', date: new Date('2026-01-02T10:00:00Z'), seq: 2 },
            { _id: 'p3', kind: 'receipt', applyTo: 'order', order: 'oA', amount: 2000, status: 'active', date: new Date('2026-01-03T10:00:00Z'), seq: 3 }
        ];

        const stmt = buildStatement({ customer, orders: [orderA], payments });
        const deltas = stmt.entries.map((e) => e.delta);
        const balances = stmt.entries.map((e) => e.balance);

        expect(deltas).toEqual([0, 4000, -2000, -2000]);
        expect(balances).toEqual([0, 4000, 2000, 0]);
        expect(stmt.finalBalance).toBe(0);
    });

    test('Randomized property test: final balance of buildStatement matches computeState().khataBalance', () => {
        for (let iter = 0; iter < 100; iter++) {
            const customer = {
                _id: 'c_rnd',
                legacyBalance: round2((Math.random() - 0.5) * 2000)
            };

            const numOrders = Math.floor(Math.random() * 4) + 1;
            const orders = [];
            for (let i = 0; i < numOrders; i++) {
                const isDelivered = Math.random() > 0.3;
                const isCancelled = !isDelivered && Math.random() > 0.5;
                orders.push({
                    _id: `ord_${i}`,
                    netAmount: round2(Math.floor(Math.random() * 5000) + 500),
                    status: isDelivered ? 'Delivered' : isCancelled ? 'Cancelled' : 'Pending',
                    deliveredAt: isDelivered ? new Date(2026, 0, Math.floor(Math.random() * 20) + 1) : null
                });
            }

            const payments = [];
            let seq = 1;
            const numPayments = Math.floor(Math.random() * 8) + 1;
            for (let j = 0; j < numPayments; j++) {
                const targetOrder = orders[Math.floor(Math.random() * orders.length)];
                const kinds = ['receipt', 'credit_applied', 'refund', 'credit_created'];
                const kind = kinds[Math.floor(Math.random() * kinds.length)];
                let applyTo = 'order';
                if (kind === 'receipt') {
                    applyTo = ['order', 'opening', 'credit'][Math.floor(Math.random() * 3)];
                } else if (kind === 'refund') {
                    applyTo = ['order', 'credit'][Math.floor(Math.random() * 2)];
                } else if (kind === 'credit_applied') {
                    applyTo = ['order', 'opening'][Math.floor(Math.random() * 2)];
                }

                payments.push({
                    _id: `pay_${j}`,
                    kind,
                    applyTo,
                    order: applyTo === 'order' || kind === 'credit_created' ? targetOrder._id : null,
                    amount: round2(Math.floor(Math.random() * 1000) + 50),
                    status: Math.random() > 0.2 ? 'active' : 'voided',
                    date: new Date(2026, 0, Math.floor(Math.random() * 25) + 1),
                    seq: seq++
                });
            }

            const state = computeState({ customer, orders, payments });
            const stmt = buildStatement({ customer, orders, payments });
            expect(round2(stmt.finalBalance)).toBe(round2(state.khataBalance));
        }
    });
});

