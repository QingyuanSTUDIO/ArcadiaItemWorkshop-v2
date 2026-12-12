// Exercise the real admin pages on loopback only, with an isolated in-memory database.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createServer } = require('node:net');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

async function check() {
  const output = process.env.ADMIN_SCREENSHOT_DIR || join(tmpdir(),'arcadia-admin-ui');
  mkdirSync(output, { recursive:true });
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const password = randomUUID();
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd:join(__dirname,'..'), windowsHide:true, stdio:['ignore','pipe','inherit'],
    env:{ ...process.env, PORT:String(port),HOST:'127.0.0.1', DATABASE_PATH:':memory:',
      ALLOWED_ORIGINS:'https://tavern.example', TRUST_PROXY:'true', ADMIN_USERNAME:'admin',
      ADMIN_PASSWORD:password, SESSION_SECRET:randomUUID(), DEBUG_ERRORS:'false',
      DIRECT_HOST:'', DIRECT_TLS_CERT:'', DIRECT_TLS_KEY:'' },
  });
  let browser, page;
  const errors = [];
  const post = async (url, data, token, ip = '192.0.2.1') => {
    const r = await fetch(base + '/api/' + url,{method:'POST',headers:{'Content-Type':'application/json',
      'X-Real-IP':ip, ...(token && {Authorization:`Bearer ${token}`})},body:JSON.stringify(data)});
    assert.ok(r.ok,`${url}: ${r.status}`); return r.json();
  };
  try {
    await once(child.stdout,'data',{signal:AbortSignal.timeout(8000)});
    const admin = await post('admin/login',{username:'admin',password});
    const names = ['Moonlit','Mira','Sora','Vega','Orion','Lumen','daybreak','Traveler_0123456789abcdefghijklm'];
    const greetings = ['北岸的集市今天开放了，有人一起去吗？','刚刚整理了新的世界书。','想在工坊里找一张星图。','收到，稍后在钟楼见。'];
    for (const [index,username] of names.entries()) {
      const account = {username,password:randomUUID()};
      const ip = index === 7 ? '2001:db8:1234:abed:1345:6789:abcd:effe' : `192.0.2.${10+index}`;
      await post('auth/register',account,null,ip);
      if (index < greetings.length) {
        const {token} = await post('auth/login',account,null,ip);
        await post('chat/messages',{content:greetings[index]},token,ip);
      }
    }
    for (const [id,name] of ['远行者手记','海风旧信','月光集市','城门守望'].entries()) {
      await post('admin/worldbook',{name, uid:'arc-'+id,worldbookName:'阿卡狄亚',category:'商品',content:'海风从塔楼的窗边吹过。\n\n晨光初现，远处的港口传来第一声钟响。',strategy:{type:'selective',keys:['钟楼','港口']},position:{type:'after_character_definition',order:100}},admin.token);
    }
    browser = await chromium.launch({headless:true, ...(process.env.PLAYWRIGHT_CHANNEL && {channel:process.env.PLAYWRIGHT_CHANNEL})});
    page = await browser.newPage({ viewport:{width:1440,height:900},locale:'zh-CN',extraHTTPHeaders:{'X-Real-IP':'192.0.2.1'}});
    page.setDefaultTimeout(4800);
    page.on('pageerror',e=>errors.push(e.message));
    page.on('console', m=>{if (m.type()==='error' && !m.text().includes('Failed to load resource')) errors.push(m.text());});
    await page.route('**/*',r=>new URL(r.request().url()).origin===base?r.continue():r.abort());
    const click = s => page.locator(s).first().click();
    const wait = s => page.locator(s).first().waitFor();
    const shot = async name => {
      for (const width of [1440,1024,861,768,320,390]) {
        await page.setViewportSize({width,height:width<700?844:900});
        const layout = await page.evaluate(() => ({
          width:document.documentElement.scrollWidth,
          icons:[...document.querySelectorAll('svg.ico')].filter(el=>el.getClientRects().length>0).some(el=>el.getBBox().width>0),
          version:[...document.querySelectorAll('.version')].some(el=>el.offsetWidth && el.textContent==='v2'),
        }));
        assert.ok(layout.width<=width+1,`${name} ${width}: ${layout.width}`);
        assert.ok(layout.version && layout.icons,`${name} ${width}: version or icons missing`);
        if (width===1440 || width===390) await page.screenshot({path:join(output,`${name}-${width}.png`)});
      }
      await page.setViewportSize({width:1440,height:900});
    };
    await page.goto(base+'/admin/users');
    await wait('#loginBtn'); await shot('login');
    await page.fill('#username','admin'); await page.fill('#password',password); await click('#loginBtn');
    await wait('[data-user]'); await shot('users');
    await page.fill('#query','Traveler_'); await click('[data-user]');
    await page.setViewportSize({width:320,height:720});
    assert.equal(await page.innerText('#personName'), names.at(-1));
    assert.ok(await page.locator('#person').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
    await click('#close'); await page.fill('#query','');
    await page.setViewportSize({width:1440,height:900});
    await click('[data-user="0"]'); assert.equal(await page.locator('#setRole').count(),0); await click('#close');
    await page.fill('#query','Moonlit'); await click('[data-user]');
    await click('#setRole'); await click('[value="cancel"]'); await click('[data-method="account"]'); await click('#yes');
    await wait('#users .red'); await click('[data-user]'); await click('[data-method="account"]'); await click('#yes');
    await page.locator('#users .red').waitFor({state:'hidden'});
    await click('#nav a[href="/admin"]'); await wait('.chart'); await shot('overview');
    await page.selectOption('#range','30'); await page.waitForFunction(()=>document.querySelectorAll('.chart g').length===30);
    await click('#nav a[href="/admin/content"]'); await wait('#content'); await shot('content');
    await page.setViewportSize({width:390,height:844});
    await page.locator('#content').evaluate(el=>el.scrollIntoView({block:'center'}));
    assert.ok(await page.evaluate(()=>document.querySelector('#save').getBoundingClientRect().bottom <= document.querySelector('#nav').getBoundingClientRect().top));
    await page.setViewportSize({width:1440,height:900});
    await page.fill('#name','云港来信'); await page.fill('#uid','new-uid'); await page.uncheck('#enabled');
    await click('[data-section="workshop"]'); await click('#confirmDialog [value="cancel"]');
    assert.equal(await page.inputValue('#name'),'云港来信');
    await click('#save'); await wait('#entries button:has-text("云港来信")');
    await page.reload(); await wait('#entries button:has-text("云港来信")'); await click('#entries button:has-text("云港来信")');
    assert.equal(await page.isChecked('#enabled'),false); assert.equal(await page.inputValue('#uid'),'new-uid');
    await click('#add'); await page.fill('#name','重复编号'); await page.fill('#wb','阿卡狄亚'); await page.fill('#uid','new-uid'); await click('#save');
    await wait('#entryError:not(:empty)'); assert.match(await page.innerText('#entryError'),/UID/);
    await click('#cancel'); await click('#yes'); await click('#nav a[href="/admin/chat"]');
    await wait('[data-status]'); await shot('chat');
    await click('[data-status="hidden"]'); await wait('[data-status="published"]'); await click('[data-status="published"]');
    await page.setViewportSize({width:390,height:844}); await click('#usersTab'); await wait('[data-mute]');
    await click('[data-mute]'); await page.fill('#reason','隔离测试'); await click('#muteSubmit'); await wait('[data-unmute]');
    await click('[data-unmute]'); await click('#yes'); await page.locator('[data-unmute]').waitFor({state:'hidden'});
    await click('#logout'); await click('#yes'); await wait('#loginBtn');
    assert.deepEqual(errors,[]);
    console.log('PASS admin v2 login, users, actions, overview, editor, chat, logout, responsive layouts:',output);
  } catch(e) {
    console.error(errors,await page?.locator('[role=alert]').allTextContents());
    await page?.screenshot({path:join(output,'failure.png')}).catch(()=>{}); throw e;
  } finally {
    await browser?.close();
    if (child.exitCode===null) {const exit=once(child,'exit');child.kill();await exit;}
  }
}
check().catch(e=>{console.error(e);process.exitCode=1;});
