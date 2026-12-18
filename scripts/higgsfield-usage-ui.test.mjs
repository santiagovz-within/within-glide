import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function load(path, dependencies = {}, fetch) {
  const { outputText } = ts.transpileModule(readFileSync(new URL('../src/' + path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  new Function('require', 'exports', 'fetch', 'window', outputText)(
    name => dependencies[name] ?? require(name), exports, fetch,
    { location: { search: '' }, addEventListener() {}, removeEventListener() {} },
  );
  return exports;
}

function elements(tree) {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  if (!tree?.props) return [];
  return [tree, ...elements(tree.props.children)];
}

function text(tree) {
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree);
  if (Array.isArray(tree)) return tree.map(text).join('');
  return text(tree?.props?.children ?? []);
}

const totals = { used: 12.125, reserved: 2, estimated: 0.5, unknown: 1 };
async function fixture({ isAdmin = false, connected = true, limit = null, usageAdmin = isAdmin } = {}) {
  const requests = [];
  const connection = { isAdmin, configured: true, connected };
  const usage = { ...totals, isAdmin: usageAdmin, limit, remaining: limit === null ? null : 0,
    users: [{ ...totals, userId: 'someone', name: 'Private teammate' }] };
  const fakeFetch = async (url, options) => {
    requests.push({ url, ...options });
    if (options.method === 'POST') return Response.json({ ...usage, ...JSON.parse(options.body) });
    return Response.json(url.endsWith('/connection') ? connection : usage);
  };
  let hooks;
  const react = {
    useState: initial => hooks.state(initial),
    useEffect: effect => hooks.effect(effect),
  };
  const { HiggsfieldConnection } = load('components/settings/HiggsfieldConnection.tsx', { react }, fakeFetch);

  async function mount({ type, props }) {
    const values = [], effects = [];
    let cursor, tree, mounted = false;
    function render() {
      cursor = 0;
      hooks = {
        state(initial) {
          const i = cursor++;
          if (!(i in values)) values[i] = initial;
          return [values[i], value => { values[i] = typeof value === 'function' ? value(values[i]) : value; }];
        },
        effect(fn) { if (!mounted) effects.push(fn); },
      };
      tree = type(props);
    }
    render();
    mounted = true;
    const cleanup = effects.map(effect => effect());
    await new Promise(resolve => setImmediate(resolve));
    render();
    for (const fn of cleanup) fn?.();
    return {
      text: () => text(tree), render,
      find: name => elements(tree).find(el => el.type === name || el.type.name === name),
    };
  }
  const settings = await mount({ type: HiggsfieldConnection });
  const daily = await mount(settings.find('DailyUsage'));
  const form = daily.find('DailyLimit');
  return { settings, daily, limitForm: form && await mount(form), requests };
}

test('ordinary users see shared status and personal usage only, even with an unexpected team payload', async () => {
  for (const connected of [true, false]) {
    const { settings, daily, limitForm } = await fixture({ connected, usageAdmin: true });
    assert.equal(settings.find('button'), undefined);
    assert.match(settings.text(), connected ? /Connected/ : /admin manages/);
    assert.match(settings.text(), /keeps uploaded media and results/);
    assert.match(daily.text(), /12.125 credits · No cap/);
    assert.match(daily.text(), /2 reserved · 0.5 estimated · 1 unpriced/);
    assert.doesNotMatch(daily.text(), /Private teammate/);
    assert.equal(limitForm, undefined);
  }
});

test('only an admin can manage the shared connection, inspect team usage and set an optional daily limit', async () => {
  const { settings, daily, limitForm, requests } = await fixture({ isAdmin: true, connected: false });
  assert.match(settings.text(), /Connect Higgsfield/);
  assert.match(settings.text(), /All approved Glide users can spend/);
  assert.match(daily.text(), /Private teammate/);
  assert.equal(limitForm.find('select').props.value, 'track');
  assert.equal(limitForm.find('button').props.disabled, true);
  limitForm.find('select').props.onChange({ target: { value: 'cap' } });
  limitForm.render();
  for (const value of ['', '-1', '1.12345', '1000000001', '25.1234']) {
    limitForm.find('input').props.onChange({ target: { value } });
    limitForm.render();
    assert.equal(limitForm.find('button').props.disabled, value !== '25.1234');
    await limitForm.find('button').props.onClick();
  }
  const posts = requests.filter(req => req.method === 'POST');
  assert.deepEqual(posts.map(req => [req.url, JSON.parse(req.body)]), [['/api/higgsfield/usage', { limit: 25.1234 }]]);
});

test('zero pauses submissions and choosing track only sends null, distinct from zero', async () => {
  const { settings, daily, limitForm, requests } = await fixture({ isAdmin: true, limit: 0 });
  assert.match(settings.text(), /Disconnect/);
  assert.match(daily.text(), /paused Higgsfield/);
  assert.equal(limitForm.find('input').props.value, '0');
  limitForm.find('select').props.onChange({ target: { value: 'track' } });
  limitForm.render();
  await limitForm.find('button').props.onClick();
  assert.deepEqual(JSON.parse(requests.at(-1).body), { limit: null });
});

test('canvas and chat distinguish admin actions, unpriced work and provider credit limits', () => {
  const { HiggsfieldCredits } = load('components/canvas/nodes/HiggsfieldCredits.tsx', { 'next/link': { default: 'a' } });
  const render = options => text(HiggsfieldCredits({ options }));
  assert.match(render({ connected: false, isAdmin: true }), /Connect shared Higgsfield/);
  assert.match(render({ connected: false, isAdmin: false }), /Contact a Glide admin/);
  assert.match(render({ connected: true, usage: { ...totals, limit: null } }), /12.125 credits today.*1 unpriced/);
  assert.match(render({ connected: true, usage: { ...totals, limit: 20 } }), /awaiting cost/);
  assert.match(render({ connected: true, usage: { ...totals, limit: 0 } }), /paused by admin/);
});
