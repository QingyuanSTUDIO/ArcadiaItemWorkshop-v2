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
    env:{ ...process.env, NODE_TEST_CONTEXT:'admin-ui-check', PORT:String(port),HOST:'127.0.0.1', DATABASE_PATH:':memory:',
      ALLOWED_ORIGINS:'https://tavern.example', TRUST_PROXY:'true', ADMIN_USERNAME:'admin',
      ADMIN_PASSWORD:password, SESSION_SECRET:randomUUID(), DEBUG_ERRORS:'false',
      DIRECT_HOST:'', DIRECT_TLS_CERT:'', DIRECT_TLS_KEY:'' },
  });
  let browser, page;
  const errors = [];
  const post = async (url, data, token, ip = '192.0.2.1') => {
    const r = await fetch(base + '/api/' + url,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json',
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
    const shot = async (name, focus) => {
      if (focus) await page.locator('#notice').waitFor({state:'hidden'});
      for (const width of [1440,1024,926,861,768,320,390]) {
        await page.setViewportSize({width,height:width<700?844:900});
        if (focus) {
          await page.locator(focus).evaluate((el, mobile) => {
            const top = mobile ? el.getBoundingClientRect().top + scrollY - 16 : 0;
            scrollTo(0, top);
          }, width < 700);
        }
        const layout = await page.evaluate(() => ({
          width:document.documentElement.scrollWidth,
          icons:[...document.querySelectorAll('svg.ico')].filter(el=>el.getClientRects().length>0).some(el=>el.getBBox().width>0),
          version:[...document.querySelectorAll('.version')].some(el=>el.offsetWidth && el.textContent==='v2'),
        }));
        assert.ok(layout.width<=width+1,`${name} ${width}: ${layout.width}`);
        assert.ok(layout.version && layout.icons,`${name} ${width}: version or icons missing`);
        if (focus && width < 700) {
          const visible = await page.locator(focus === '#chatTabs' ? '#saveAnnouncement' : '#runCleanup').evaluate(el => {
            const {top,bottom} = el.getBoundingClientRect();
            return top >= 0 && bottom <= document.querySelector('#nav').getBoundingClientRect().top;
          });
          assert.ok(visible, `${name} ${width}: actions behind navigation`);
        }
        if (width===1440 || width===390) await page.screenshot({path:join(output,`${name}-${width}.png`)});
      }
      await page.setViewportSize({width:1440,height:900});
      if (focus) await page.evaluate(() => scrollTo(0,0));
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
    await checkChatSettings(page, click, wait, shot, base, (path, body) => post(path,body,admin.token));
    await click('#logout'); await click('#yes'); await wait('#loginBtn');
    assert.deepEqual(errors,[]);
    console.log('PASS admin v2 login, users, actions, overview, editor, chat, announcement, cleanup, logout, responsive layouts:',output);
  } catch(e) {
    console.error(errors,await page?.locator('[role=alert]').allTextContents());
    await page?.screenshot({path:join(output,'failure.png')}).catch(()=>{}); throw e;
  } finally {
    await browser?.close();
    if (child.exitCode===null) {const exit=once(child,'exit');child.kill();await exit;}
  }
}

async function checkChatSettings(page, click, wait, shot, base, post) {
  const ready = () => wait('#announcementFields:enabled');
  const get = async path => {
    const response = await page.request.get(`${base}/api/${path}`, {maxRedirects:0});
    assert.equal(response.status(), 200);
    return response.json();
  };
  const live = async () => (await get('chat/messages?limit=1')).announcement;
  const fields = { title:'#announcementTitle', version:'#announcementVersion', content:'#announcementContent' };
  const fill = async values => {
    for (const [key, value] of Object.entries(values)) await page.fill(fields[key], value);
  };
  const submit = async (selector, path, body, expectedStatus = 200) => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === `${base}/api/admin/chat/${path}` && r.request().method() === 'POST'),
      click(selector),
    ]);
    assert.equal(response.status(), expectedStatus, path);
    assert.deepEqual(response.request().postDataJSON(), body);
    await wait(path === 'announcement' ? '#announcementFields:enabled' : '#cleanupFields:enabled');
    return response.json();
  };
  await click('#settingsTab'); await ready();
  assert.ok(await page.isDisabled('#clearAnnouncement'));
  assert.ok(await page.isDisabled('#publishAnnouncement'));
  assert.equal(await page.isChecked('#cleanupEnabled'), false);
  assert.match(await page.innerText('#scheduleTime'), /北京时间 04:00/);
  assert.equal(await page.inputValue('#retentionDays'), '30');
  assert.equal(await page.inputValue('#maxMessages'), '10000');
  assert.ok(await page.isDisabled('#runCleanup'));
  assert.match(await page.innerText('#cleanupLastRun'), /尚未/);

  await page.setViewportSize({width:320,height:720});
  await fill({title:'W'.repeat(80),version:'V'.repeat(32),content:'x'.repeat(1200)});
  assert.equal(await page.innerText('#announcementLength'), '1200 / 1200');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
    [...document.querySelectorAll('#announcementPreview, #announcementPreview *')].every(el => el.scrollWidth <= el.clientWidth+1)));
  await page.setViewportSize({width:390,height:844});
  const literal = {title:'<b>公告</b>', version:'<i>2.14</i>', content:'第一行\n<img src="x"> & **原文**'};
  await fill(literal);
  for (const [key, text] of Object.entries(literal)) {
    const selector = '#preview' + key[0].toUpperCase() + key.slice(1);
    assert.equal(await page.textContent(selector), text);
    assert.equal(await page.locator(selector+' *').count(), 0);
  }
  await submit('#saveAnnouncement','announcement',{action:'draft',...literal});
  assert.equal(await live(), null);
  await page.reload(); await click('#settingsTab'); await ready();
  assert.equal(await page.inputValue(fields.content), literal.content);
  assert.equal(await page.locator('#announcementPreview img').count(), 0);
  assert.match(await page.innerText('#announcementUpdated'), /草稿已保存/);
  const first = {title:'北岸集市开放',version:'2.13',content:'欢迎来到北岸集市。'};
  await fill(first);
  await submit('#publishAnnouncement','announcement',{action:'publish',...first});
  assert.equal((await live()).content, first.content);
  assert.equal(await page.innerText('#publishAnnouncement'), '更新公告');
  const next = {title:'月光集市 · 终端更新',version:'2.14',content:'旅人们，月光集市已开放。\n更新终端后，可在工坊查看本期上新。'};
  await fill(next);
  await submit('#saveAnnouncement','announcement',{action:'draft',...next});
  assert.equal((await live()).content, first.content);
  await page.reload(); await click('#settingsTab'); await ready();
  await click('#publishedAnnouncement summary');
  await wait('#announcementDiff');
  assert.equal(await page.innerText('#publishedContent'), first.content);
  assert.equal(await page.inputValue(fields.content), next.content);
  await submit('#publishAnnouncement','announcement',{action:'publish',...next});
  assert.equal((await live()).content, next.content);
  assert.ok(await page.isHidden('#announcementDiff'));
  const pending = { ...next, content:next.content+'\n下期预告将在周五发布。' };
  await fill(pending);
  await click('#clearAnnouncement'); await click('#confirmDialog [value=cancel]');
  assert.equal((await live()).title, next.title);
  await click('#clearAnnouncement');
  await submit('#yes','announcement',{action:'withdraw',...pending});
  assert.equal(await live(), null);
  assert.equal((await get('admin/chat/config')).announcement.content, next.content);
  assert.equal(await page.inputValue(fields.content), pending.content);
  assert.ok(await page.isDisabled('#clearAnnouncement'));
  await fill(next);
  await submit('#publishAnnouncement','announcement',{action:'publish',...next});
  console.log('PASS plain text, draft, publish, update, withdrawal and unsaved edits');

  const preview = () => submit('#previewCleanup','cleanup/preview',{});
  assert.equal((await preview()).willDelete, 0);
  assert.ok(await page.isDisabled('#runCleanup'));
  await click('#messagesTab'); await wait('[data-status="hidden"]');
  const hiddenId = await page.locator('[data-status="hidden"]').first().getAttribute('data-id');
  await click('[data-status="hidden"]'); await wait('[data-status="published"]');
  // Exceed the smallest real cap in the isolated database without touching the service clock.
  for (let i = 0; i < 1000; i += 10) {
    await Promise.all(Array.from({length:10}, (_,j) => post('chat/messages',{content:`北岸集市留言 ${i+j}`})));
  }
  await click('#settingsTab'); await ready();
  assert.equal(await page.innerText('#publishedCount'), '1,003');
  assert.equal(await page.innerText('#hiddenCount'), '1');
  await fill(pending);
  const policy = {enabled:true, retentionDays:7, maxMessages:1000};
  await page.selectOption('#retentionDays','7'); await page.selectOption('#maxMessages','1000');
  await page.check('#cleanupEnabled');
  assert.equal(await page.innerText('#scheduleState'), '待开启');
  assert.ok(await page.isDisabled('#previewCleanup'));
  assert.ok(await page.isDisabled('#runCleanup'));
  await click('#reload'); await ready();
  assert.equal(await page.inputValue(fields.content), pending.content);
  assert.equal(await page.inputValue('#retentionDays'), '7');
  assert.ok(await page.isDisabled('#previewCleanup'));
  await shot('chat-cleanup-unsaved','#cleanupFields');
  await submit('#saveCleanup','config',policy);
  assert.equal(await page.innerText('#scheduleState'), '已开启');
  assert.equal((await get('admin/chat/config')).cleanup.enabled, true);
  assert.ok(await page.isDisabled('#runCleanup'));
  assert.equal((await preview()).willDelete, 3);
  assert.ok(await page.isEnabled('#runCleanup'));
  await page.uncheck('#cleanupEnabled');
  assert.ok(await page.isDisabled('#runCleanup'));
  assert.ok(await page.isDisabled('#previewCleanup'));
  await page.check('#cleanupEnabled');
  assert.ok(await page.isDisabled('#runCleanup'));
  await page.selectOption('#maxMessages','5000');
  assert.ok(await page.isDisabled('#previewCleanup'));
  await page.selectOption('#maxMessages','1000');
  await click('#messagesTab'); await wait('[data-status]'); await click('#settingsTab'); await ready();
  assert.equal(await page.inputValue(fields.content), pending.content);
  assert.ok(await page.isChecked('#cleanupEnabled'));
  // A second admin changed the limits. The UI must display them before accepting a token.
  await post('admin/chat/config', {...policy,retentionDays:15});
  await preview();
  assert.ok(await page.isDisabled('#runCleanup'));
  assert.equal(await page.inputValue('#retentionDays'), '15');
  assert.match(await page.innerText('#cleanupStatus'), /重新预览/);
  const stale = await preview();
  assert.equal(stale.willDelete, 3);
  assert.match(await page.innerText('#cleanupStatus'), /3 条公开留言/);
  await shot('chat-announcement','#chatTabs');
  await click('#runCleanup'); await wait('#confirmDialog[open]');
  assert.match(await page.innerText('#confirmText'), /3 条公开留言.*1 条隐藏留言.*不可撤销/);
  await click('#confirmDialog [value=cancel]');
  assert.equal((await get('admin/chat/config')).publishedCount, 1003);
  await post('chat/messages',{content:'预览后新增的留言'});
  await click('#runCleanup');
  await submit('#yes','cleanup',{previewToken:stale.previewToken},409);
  assert.ok(await page.isDisabled('#runCleanup'));
  assert.match(await page.innerText('#cleanupStatus'), /重新预览/);
  assert.equal((await get('admin/chat/config')).publishedCount, 1004);
  assert.equal(await page.innerText('#publishedCount'), '1,004');
  assert.match(await page.innerText('#cleanupError'), /重新预览/);
  await shot('chat-cleanup-conflict','#cleanupFields');
  assert.equal(await page.inputValue(fields.content), pending.content);
  await page.uncheck('#cleanupEnabled');
  await submit('#saveCleanup','config',{enabled:false,retentionDays:15,maxMessages:1000});
  const fresh = await preview();
  assert.equal(fresh.willDelete, 4);
  assert.notEqual(fresh.previewToken, stale.previewToken);
  await shot('chat-cleanup','#cleanupFields');
  await page.setViewportSize({width:390,height:844});
  await click('#runCleanup'); await wait('#confirmDialog[open]');
  await shot('chat-cleanup-confirm','#cleanupFields');
  const {result} = await submit('#yes','cleanup',{previewToken:fresh.previewToken});
  assert.deepEqual(result, {deleted:4,publishedCount:1000,hiddenCount:1});
  assert.match(await page.innerText('#cleanupLastRun'), /上次执行.*清理 4 条/);
  assert.match(await page.innerText('#cleanupStatus'), /已删除 4 条/);
  assert.equal(await page.innerText('#publishedCount'), '1,000');
  assert.equal(await page.innerText('#hiddenCount'), '1');
  assert.ok(await page.isDisabled('#runCleanup'));
  assert.equal((await get('admin/chat/messages?status=hidden')).messages[0].id, hiddenId);
  assert.equal(await page.inputValue(fields.content), pending.content);
  assert.equal((await live()).content, next.content);
  await shot('chat-cleanup-result','#cleanupFields');
  await submit('#saveAnnouncement','announcement',{action:'draft',...pending});
  console.log('PASS saved rules, dirty guard, cancel, real 409, new preview, deleted 4, 1000 public and 1 hidden retained');
}

check().catch(e=>{console.error(e);process.exitCode=1;});
