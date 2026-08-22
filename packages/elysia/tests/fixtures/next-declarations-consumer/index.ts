import { logtide, type LogtideElysiaOptions } from '../../../dist/next.js';

const options: LogtideElysiaOptions = {
  dsn: 'https://example-key@example.com',
  service: 'declaration-consumer',
};

logtide(options);
