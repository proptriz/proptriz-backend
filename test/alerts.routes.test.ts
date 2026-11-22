import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';

jest.mock('../src/helpers/jwt', () => ({ decodeUserToken: jest.fn() }));
jest.mock('../src/services/savedSearch.service', () => {
  class V extends Error { status = 400; }
  class L extends Error { status = 409; }
  class N extends Error { status = 404; }
  return {
    SavedSearchValidationError: V, SavedSearchLimitError: L, SavedSearchNotFoundError: N,
    MAX_SAVED_SEARCHES: 10,
    listSavedSearches: jest.fn().mockResolvedValue([{ id: 's1', name: 'Lekki' }]),
    createSavedSearch: jest.fn(),
    updateSavedSearch: jest.fn(),
    deleteSavedSearch: jest.fn(),
    previewMatchCount: jest.fn().mockResolvedValue({ count: 4, capped: false }),
  };
});

import alertsRoutes from '../src/routes/alerts.routes';
import * as searches from '../src/services/savedSearch.service';
import { decodeUserToken } from '../src/helpers/jwt';

const USER_ID = '64b7f0c2a1b2c3d4e5f60718';
const app = express();
app.use(express.json());
app.use(cookieParser());
app.use('/alerts', alertsRoutes);

const signedIn = () => (decodeUserToken as jest.Mock).mockResolvedValue({ _id: { toString: () => USER_ID }, display_name: 'Ada' });
const mocked = searches as jest.Mocked<typeof searches>;

beforeEach(() => jest.clearAllMocks());

describe('saved search routes', () => {
  describe.each([
    ['get', '/alerts/searches'],
    ['get', '/alerts/searches/preview'],
    ['post', '/alerts/searches'],
    ['patch', '/alerts/searches/abc'],
    ['delete', '/alerts/searches/abc'],
  ] as const)('%s %s', (method, path) => {
    it('rejects a request with no sign-in', async () => {
      const res = await (request(app) as any)[method](path).send({});
      expect(res.status).toBe(401);
      expect(mocked.createSavedSearch).not.toHaveBeenCalled();
      expect(mocked.deleteSavedSearch).not.toHaveBeenCalled();
    });
  });

  beforeEach(signedIn);

  it('lists the signed-in person\'s searches, with the limit', async () => {
    const res = await request(app).get('/alerts/searches').set('Authorization', 'Bearer t');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, searches: [{ id: 's1', name: 'Lekki' }], limit: 10 });
    expect(mocked.listSavedSearches).toHaveBeenCalledWith(USER_ID);
  });

  it('creates a search for the session user, ignoring any user id in the body', async () => {
    mocked.createSavedSearch.mockResolvedValue({ id: 's2' } as any);
    const res = await request(app).post('/alerts/searches').set('Authorization', 'Bearer t')
      .send({ user: 'someone-else', userId: 'someone-else', category: 'house' });
    expect(res.status).toBe(201);
    expect(mocked.createSavedSearch).toHaveBeenCalledWith(USER_ID, expect.objectContaining({ category: 'house' }));
  });

  it('turns service errors into the right status and a readable message', async () => {
    mocked.createSavedSearch.mockRejectedValueOnce(new (searches as any).SavedSearchValidationError('Invalid postcode or prefix'));
    let res = await request(app).post('/alerts/searches').set('Authorization', 'Bearer t').send({});
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, message: 'Invalid postcode or prefix' });

    mocked.createSavedSearch.mockRejectedValueOnce(new (searches as any).SavedSearchLimitError('You can save up to 10 searches.'));
    res = await request(app).post('/alerts/searches').set('Authorization', 'Bearer t').send({});
    expect(res.status).toBe(409);

    mocked.createSavedSearch.mockRejectedValueOnce(new Error('mongo exploded: secret detail'));
    res = await request(app).post('/alerts/searches').set('Authorization', 'Bearer t').send({});
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('secret detail');
  });

  it('updates and deletes by id for the session user; a missing search is a 404', async () => {
    mocked.updateSavedSearch.mockResolvedValue({ id: 's1', active: false } as any);
    let res = await request(app).patch('/alerts/searches/s1').set('Authorization', 'Bearer t').send({ active: false });
    expect(res.status).toBe(200);
    expect(mocked.updateSavedSearch).toHaveBeenCalledWith(USER_ID, 's1', { active: false });

    mocked.deleteSavedSearch.mockRejectedValueOnce(new (searches as any).SavedSearchNotFoundError('Saved search not found'));
    res = await request(app).delete('/alerts/searches/zzz').set('Authorization', 'Bearer t');
    expect(res.status).toBe(404);
  });

  it('previews how many listings match, from the query string', async () => {
    const res = await request(app).get('/alerts/searches/preview?category=house&min_price=1000').set('Authorization', 'Bearer t');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, count: 4, capped: false });
    expect(mocked.previewMatchCount).toHaveBeenCalledWith({ category: 'house', min_price: '1000' });
  });
});
