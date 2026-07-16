jest.mock('ora', () => {
  return jest.fn(() => ({
    start: jest.fn().mockReturnThis(),
    succeed: jest.fn().mockReturnThis(),
    fail: jest.fn().mockReturnThis(),
    stop: jest.fn().mockReturnThis(),
    text: '',
  }));
});

jest.mock('chalk', () => {
  const chain = new Proxy((s: string) => s, {
    get: () => chain,
    apply: (_t, _this, args: unknown[]) => String(args[0] ?? ''),
  });
  return {
    __esModule: true,
    default: chain,
  };
});
