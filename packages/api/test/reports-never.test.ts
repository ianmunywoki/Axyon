import { makeKit } from './gate2-kit.js';
import { reportViewSuite } from './report-views.js';
import { TODAY } from './reports-kit.js';

const start = Date.parse(`${TODAY}T08:00:00Z`);
const make = (ordinaryOwner: boolean) => async () => {
  const kit = await makeKit(start, {}, { ordinaryOwner });
  return { kit, ordinary: ordinaryOwner, close: kit.close };
};

reportViewSuite('the report views and their role, owned by an ordinary role as in production', make(true));
reportViewSuite('the report views and their role, owned by a superuser: their own conditions alone', make(false));
