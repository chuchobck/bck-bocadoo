import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DinerKit } from './diner-kit';
import { Probe } from './probe';

const probe = Probe.fromEnv();

describe.skipIf(!probe)('Caja: pedidos solo de carta (almuerzo null) en GET /v1/caja/pedidos', () => {
  const k = new DinerKit(probe!, 99);
  beforeAll(() => k.start());
  afterAll(() => k.stop());
  beforeEach(() => probe!.begin());
  afterEach(() => probe!.rollback());

  type Local = Awaited<ReturnType<DinerKit['activeOwner']>>;

  async function cola(o: Local) {
    const r = await k.as(o).post('/v1/menu/platos', { categoria: 'BEBIDA', nombre: 'Cola carta', precioCentavos: 100 });
    expect(r.statusCode, r.body).toBe(201);
    return (
      await probe!.sql<{ public_id: string }>(
        `SELECT p.public_id FROM plato p JOIN restaurante r ON r.restaurante_id = p.restaurante_id WHERE r.public_id = $1 AND p.nombre = 'Cola carta'`,
        [o.restaurante],
      )
    ).rows[0]!.public_id;
  }
  async function pedir(o: Local, platoId: string, conPlan = false, extra: object = {}) {
    const d = conPlan ? await k.dinerWithPlan(o) : await k.diner();
    const r = await k
      .as(d)
      .post('/v1/mis/pedidos', { restaurante: o.restaurante, cartaItems: [{ platoId, cantidad: 1 }], ...extra }, randomUUID());
    expect(r.statusCode, r.body).toBe(201);
    return r.json() as { id: string; qr: string };
  }

  it('el pedido solo de carta EN_CAMINO sale en el listado y en el detalle; vencido, canjeado y de otro local no', async () => {
    const o = await k.activeOwner('Caja Carta'); // sin menú del día publicado
    const p = await pedir(o, await cola(o));

    const list = await k.as(o).get('/v1/caja/pedidos');
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().map((x: { id: string }) => x.id)).toEqual([p.id]);
    expect(list.json()[0]).toMatchObject({
      estado: 'EN_CAMINO',
      almuerzo: null,
      extras: [],
      cartaItems: [{ nombre: 'Cola carta', cantidad: 1, subtotalCentavos: 100 }],
      cotizacion: { lineas: [{ ref: 'carta:0', tipo: 'BEBIDA' }] },
    });
    const one = await k.as(o).get(`/v1/caja/pedidos/${p.qr}`);
    expect(one.json()).toMatchObject({ id: p.id, almuerzo: null, cartaItems: [{ nombre: 'Cola carta' }] });

    // Otro local no lo ve.
    const otro = await k.activeOwner('Otro Local');
    expect((await k.as(otro).get('/v1/caja/pedidos')).json()).toEqual([]);

    // Canjeado: sale de "en camino" (estado CANJEADA).
    const c = await k.as(o).post(`/v1/caja/pedidos/${p.id}/canjear`, {}, randomUUID());
    expect(c.statusCode, c.body).toBe(200);
    const tras = (await k.as(o).get('/v1/caja/pedidos?estado=EN_CAMINO')).json();
    expect(tras).toEqual([]);
    expect((await k.as(o).get('/v1/caja/pedidos?estado=CANJEADA')).json().map((x: { id: string }) => x.id)).toEqual([p.id]);
  });

  it('un pedido solo de carta vencido sale como EXPIRADA, no EN_CAMINO', async () => {
    const o = await k.activeOwner('Caja Carta 2');
    const p = await pedir(o, await cola(o));
    await probe!.sql(
      `UPDATE orden_cabecera SET creada_en = CURRENT_TIMESTAMP - interval '2 hours', vence_en = CURRENT_TIMESTAMP - interval '1 minute' WHERE public_id = $1`,
      [p.id],
    );
    expect((await k.as(o).get('/v1/caja/pedidos?estado=EN_CAMINO')).json()).toEqual([]);
    expect((await k.as(o).get('/v1/caja/pedidos?estado=EXPIRADA')).json()).toMatchObject([{ id: p.id, almuerzo: null }]);
  });

  it('variantes: comensal con plan/cliente, y con horaLlegada', async () => {
    const o = await k.activeOwner('Caja Carta 3');
    const id = await cola(o);
    const a = await pedir(o, id, true);
    const hh = new Date(Date.now() + 20 * 60_000);
    const b = await pedir(o, id, false, { horaLlegada: hh.toISOString() });
    const ids = (await k.as(o).get('/v1/caja/pedidos')).json().map((x: { id: string }) => x.id);
    expect(ids).toEqual(expect.arrayContaining([a.id, b.id]));
  });
});
