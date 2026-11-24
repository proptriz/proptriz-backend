import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';

jest.mock('../src/helpers/jwt', () => ({ decodeUserToken: jest.fn() }));
jest.mock('../src/services/featureInterest.service', () => {
  class V extends Error { status = 400; }
  return { FeatureInterestValidationError: V, registerInterest: jest.fn() };
});
jest.mock('../src/services/savedSearch.service', () => {
  class V extends Error { status = 400; }
  class L extends Error { status = 409; constructor(m: string, public limit: number) { super(m); } }
  class N extends Error { status = 404; }
  return {
    SavedSearchValidationError: V, SavedSearchLimitError: L, SavedSearchNotFoundError: N,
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
import * as interest from '../src/services/featureInterest.service';

const USER_ID = '64b7f0c2a1b2c3d4e5f60718';
const app = express();
app.use(express.json());
app.use(cookieParser());
app.use('/alerts', alertsRoutes);

const signedIn = () => (decodeUserToken as jest.Mock).mockResolvedValue({ _id: { toString: () => USER_ID }, display_name: 'Ada', plan: 'free' });
const mocked = searches as jest.Mocked<typeof searches>;

beforeEach(() => jest.clearAllMocks());

describe('saved search routes', () => {
  describe.each([
    ['get', '/alerts/searches'],
    ['get', '/alerts/searches/preview'],
    ['post', '/alerts/searches'],
    ['patch', '/alerts/searches/abc'],
    ['delete', '/alerts/searches/abc'],
    ['post', '/alerts/interest'],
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
    expect(res.body).toEqual({ success: true, searches: [{ id: 's1', name: 'Lekki' }], limit: 3 });
    expect(mocked.listSavedSearches).toHaveBeenCalledWith(USER_ID);
  });

  it('creates a search for the session user, ignoring any user id in the body', async () => {
    mocked.createSavedSearch.mockResolvedValue({ id: 's2' } as any);
    const res = await request(app).post('/alerts/searches').set('Authorization', 'Bearer t')
      .send({ user: 'someone-else', userId: 'someone-else', category: 'house' });
    expect(res.status).toBe(201);
    expect(mocked.createSavedSearch).toHaveBeenCalledWith(USER_ID, expect.objectContaining({ category: 'house' }), 3);
  });

  it('turns service errors into the right status and a readable message', async () => {
    mocked.createSavedSearch.mockRejectedValueOnce(new (searches as any).SavedSearchValidationError('Invalid postcode or prefix'));
    let res = await request(app).post('/alerts/searches').set('Authorization', 'Bearer t').send({});
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ success: false, message: 'Invalid postcode or prefix' });

    mocked.createSavedSearch.mockRejectedValueOnce(new (searches as any).SavedSearchLimitError('You can save up to 3 searches.', 3));
    res = await request(app).post('/alerts/searches').set('Authorization', 'Bearer t').send({});
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ success: false, message: 'You can save up to 3 searches.', limit: 3 });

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

describe('feature interest route', () => {
  beforeEach(signedIn);
  const mockedInterest = interest as jest.Mocked<typeof interest>;

  it('records interest for the session user: 201 the first time, 200 after', async () => {
    mockedInterest.registerInterest.mockResolvedValueOnce({ feature: 'more_saved_searches', created: true });
    let res = await request(app).post('/alerts/interest').set('Authorization', 'Bearer t')
      .send({ feature: 'more_saved_searches', user: 'someone-else' });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ success: true, feature: 'more_saved_searches', created: true });
    expect(mockedInterest.registerInterest).toHaveBeenCalledWith(USER_ID, 'more_saved_searches');

    mockedInterest.registerInterest.mockResolvedValueOnce({ feature: 'more_saved_searches', created: false });
    res = await request(app).post('/alerts/interest').set('Authorization', 'Bearer t').send({ feature: 'more_saved_searches' });
    expect(res.status).toBe(200);
  });

  it('turns an unknown feature into a 400', async () => {
    mockedInterest.registerInterest.mockRejectedValueOnce(new (interest as any).FeatureInterestValidationError('Unknown feature'));
    const res = await request(app).post('/alerts/interest').set('Authorization', 'Bearer t').send({ feature: 'x' });
    expect(res.status).toBe(400);
  });
});

describe('pin rate limit', () => {
  beforeEach(signedIn);

  it('limits requests that carry a pin (paid lookup), but not other previews', async () => {
    for (let i = 0; i < 20; i++) {
      const ok = await request(app).get('/alerts/searches/preview?pin_lat=6.4&pin_lng=3.4').set('Authorization', 'Bearer t');
      expect(ok.status).toBe(200);
    }
    const limited = await request(app).get('/alerts/searches/preview?pin_lat=6.4&pin_lng=3.4').set('Authorization', 'Bearer t');
    expect(limited.status).toBe(429);
    const post = await request(app).post('/alerts/searches').set('Authorization', 'Bearer t').send({ pin_lat: 6.4, pin_lng: 3.4 });
    expect(post.status).toBe(429);

    const plain = await request(app).get('/alerts/searches/preview?category=house').set('Authorization', 'Bearer t');
    expect(plain.status).toBe(200);
  });
});
