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
const builtin = require('../src/workshop-vocabulary.json');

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
    const shot = async (name, focus, action) => {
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
          version:[...document.querySelectorAll('.version')].some(el=>el.offsetWidth && el.textContent==='v2.16'),
          fits:[...document.querySelectorAll('.brand, #nav, #nav a, dialog[open], .words, #modules, #modules button, #defaultDetail, .resident-form footer')].every(el=>el.scrollWidth <= el.clientWidth+1),
        }));
        assert.ok(layout.width<=width+1,`${name} ${width}: ${layout.width}`);
        assert.ok(layout.version && layout.icons,`${name} ${width}: version or icons missing`);
        assert.ok(layout.fits,`${name} ${width}: clipped navigation, dialog or content`);
        if (name === 'resident' || name === 'resident-new') {
          const fits = await page.locator('#save').evaluate(el => {
            const {top,bottom} = el.getBoundingClientRect();
            return top >= 0 && bottom <= (innerWidth <= 740 ? document.querySelector('#nav').getBoundingClientRect().top : innerHeight);
          });
          assert.ok(fits, `${name} ${width}: save action not visible`);
        }
        if (focus && width < 700) {
          const visible = await page.locator(action || (focus === '#chatTabs' ? '#saveAnnouncement' : '#runCleanup')).evaluate(el => {
            const {top,bottom} = el.getBoundingClientRect();
            return top >= 0 && bottom <= document.querySelector('#nav').getBoundingClientRect().top;
          });
          assert.ok(visible, `${name} ${width}: actions behind navigation`);
        }
        if ((width===1440 && focus !== '#defaultDetail') || width===390) await page.screenshot({path:join(output,`${name}-${width}.png`)});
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
    await click('#cancel'); await click('#yes');
    const asAdmin = (path, body) => post(path,body,admin.token);
    await checkResidents(page, click, wait, shot, base, asAdmin);
    await checkDefaults(page, click, wait, shot, base, asAdmin);
    await checkVocabulary(page, click, wait, shot, base, asAdmin);
    await click('#nav a[href="/admin/chat"]');
    await wait('[data-status]'); await shot('chat');
    await click('[data-status="hidden"]'); await wait('[data-status="published"]'); await click('[data-status="published"]');
    await page.setViewportSize({width:390,height:844}); await click('#usersTab'); await wait('[data-mute]');
    await click('[data-mute]'); await page.fill('#reason','隔离测试'); await click('#muteSubmit'); await wait('[data-unmute]');
    await click('[data-unmute]'); await click('#yes'); await page.locator('[data-unmute]').waitFor({state:'hidden'});
    await checkChatSettings(page, click, wait, shot, base, asAdmin);
    await click('#logout'); await click('#yes'); await wait('#loginBtn');
    assert.deepEqual(errors,[]);
    console.log('PASS admin v2.16 login, users, actions, overview, editor, residents, defaults, vocabulary, chat, announcement, cleanup, logout, responsive layouts:',output);
  } catch(e) {
    console.error(errors,await page?.locator('[role=alert]').allTextContents());
    await page?.screenshot({path:join(output,'failure.png')}).catch(()=>{}); throw e;
  } finally {
    await browser?.close();
    if (child.exitCode===null) {const exit=once(child,'exit');child.kill();await exit;}
  }
}

async function checkResidents(page, click, wait, shot, base, post) {
  const path = 'resident-entries', url = `${base}/api/${path}`;
  await wait('#transfer');
  assert.deepEqual(await page.locator('#modules button').allTextContents(), ['世界书本体','创意工坊','审核队列','常驻条目','主线道具']);
  assert.deepEqual(await page.locator('#target option').allTextContents(), ['创意工坊','审核队列']);
  const requests = [];
  const listen = req => { if (req.url().startsWith(base+'/api/') && !req.url().endsWith('/auth/me')) requests.push(req); };
  page.on('request', listen);
  const read = async action => {
    const [res] = await Promise.all([page.waitForResponse(url), action()]);
    assert.equal(res.status(), 200);
    assert.equal(res.request().method(),'GET');
    await wait('#panel:not([inert]) .resident-form');
    return res.json();
  };
  const write = async (body, status = 200) => {
    const [res] = await Promise.all([page.waitForResponse(url), click('#save')]);
    assert.equal(res.request().method(), 'POST');
    assert.deepEqual(res.request().postDataJSON(), body);
    assert.equal(res.status(),status);
    const data = await res.json();
    if (status === 200) await wait(`#catalogVersion:text-is("目录版本 ${data.version}")`);
    else await wait('#entryForm:not([inert]) #entryError:not(:empty)');
    return data;
  };
  const fields = ({id,name,content,enabled,order,revision}) => ({id,name,content,enabled,order,expectedRevision:revision});
  const isolated = async () => {
    assert.equal(await page.locator('#books, #uid, #strategy, #position, #category, #target, #transfer, #remove, #reactions, .stats').count(),0);
    assert.doesNotMatch(await page.innerText('#panel'), /点赞|点踩|举报|删除|转移|保存到分区/);
  };
  const initial = await read(() => click('[data-section="resident"]'));
  assert.equal(page.url(),base+'/admin/content?module=resident');
  assert.deepEqual(initial.items.map(i=>i.id).sort(),['intro','slots']);
  assert.deepEqual(await read(() => page.reload()),initial);
  assert.equal(await page.innerText('#modules [aria-pressed="true"]'),'常驻条目');
  assert.equal(await page.innerText('#catalogVersion'),`目录版本 ${initial.version}`);
  assert.match(await page.textContent('#catalogHint'),/脚本种子.*手动确认.*新增.*保留本地开关/);
  assert.match(await page.innerText('.resident-label'),/蓝灯[\s\S]*角色定义后/);
  assert.equal(await page.locator('#entries .badge:has-text("脚本种子")').count(),2);
  await isolated();
  await shot('resident');
  const [intro,slots] = ['intro','slots'].map(id=>initial.items.find(i=>i.id===id));
  const pick = item => click(`#entries button:has-text("${item.name}")`);
  await pick(slots);
  assert.equal(await page.isChecked('#enabled'),slots.enabled);
  assert.equal(await page.inputValue('#content'),slots.content);
  await pick(intro);
  assert.equal(await page.inputValue('#order'),String(intro.order));
  const draft = '使用终端查阅委托，完成后可领取狄隆。\n实际持有的物品以本地记录为准。';
  await page.fill('#content',draft);
  for (const el of ['#reload','#add','[data-section="defaults"]','#entries button[aria-pressed="false"]']) {
    await click(el); await click('#confirmDialog [value="cancel"]');
    assert.equal(await page.inputValue('#content'),draft);
  }
  await page.setViewportSize({width:390,height:844});
  await page.uncheck('#enabled');
  await page.fill('#order','0');
  const updated = await write({...fields(intro),content:draft,order:0,enabled:false});
  assert.equal(updated.item.revision, intro.revision+1);
  assert.equal(updated.version,initial.version+1);
  assert.equal(await page.inputValue('#content'),draft);
  await page.setViewportSize({width:1440,height:900});
  await click('#add'); await isolated();
  assert.ok(await page.isDisabled('#save'));
  await page.fill('#name','港口通行规则');
  await page.fill('#content','抵达港口时，请在灯塔下的登记处出示通行证。');
  await page.locator('#notice').waitFor({state:'hidden'});
  await page.evaluate(()=>{document.activeElement.blur(); scrollTo(0,0);});
  await shot('resident-new');
  for (const [key,values,valid] of [
    ['#order',['','-1','0.5','10000'],'9999'],
    ['#name',['   ','甲\u2028乙','{{宏','图'.repeat(81)],'𠀋'.repeat(80)],
    ['#content',['   ','{{abc','abc}}','\t分隔','字'.repeat(6001)],'𠀋'.repeat(6000)],
  ]) {
    for (const v of values) {
      await page.fill(key,v);
      assert.ok(await page.isDisabled('#save') && await page.innerText('#entryError'),`${key} invalid ${v.slice(0,12)}`);
    }
    await page.fill(key,valid);
    assert.ok(await page.isEnabled('#save'));
  }
  assert.equal(await page.innerText('#contentLength'),'6000 / 6000');
  await page.fill('#name',intro.name); await page.fill('#content',draft);
  const add = {name:intro.name,content:draft,enabled:true,order:9999,expectedRevision:0};
  await write(add,409);
  assert.match(await page.innerText('#entryError'),/同名/);
  assert.equal(await page.inputValue('#content'),draft);
  const name = '港口通行规则';
  await page.fill('#name',name);
  const created = await write({...add,name});
  assert.equal(created.item.revision,1);
  assert.equal((await read(()=>page.reload())).items.length,3);
  await pick(created.item);
  assert.equal(await page.locator('#entries [aria-pressed=true] .badge').count(),0);
  const local = '旅人可凭通行证从东门进入港口。';
  await page.fill('#content',local);
  const other = await post(path,{...fields(created.item),order:150,content:'旅人请从西门进入港口，入港前需登记。'});
  await write({...fields(created.item),content:local},409);
  assert.ok(await page.isHidden('#save'));
  assert.equal(await page.inputValue('#content'),local);
  await page.route(url,r=>r.fulfill({status:503,json:{error:'暂时无法核对'}}),{times:1});
  await click('#reviewResident'); await wait('#entryError:has-text("暂时无法核对")');
  assert.equal(await page.inputValue('#content'),local);
  await click('#reviewResident'); await wait('#residentConflict[open]');
  assert.deepEqual(await page.locator('.compare p').allTextContents(),[local,other.item.content]);
  await shot('resident-conflict');
  await click('#residentConflict [value="draft"]');
  await wait('#save:enabled');
  assert.equal(await page.inputValue('#content'),local);
  assert.equal(requests.filter(req=>req.method()==='POST').length,4,'conflict review must not retry the write');
  const final = await write({...fields(created.item),content:local,expectedRevision:other.item.revision});
  const latest = await read(()=>page.reload());
  assert.deepEqual(latest.items.find(i=>i.id===created.item.id),final.item);
  assert.deepEqual(latest.items.find(i=>i.id===intro.id),updated.item);
  await isolated();
  page.off('request',listen);
  assert.deepEqual([...new Set(requests.map(req=>req.url()))],[url]);
  console.log('PASS resident entries: deep link, isolation, seeds, validation, unsaved edits, mobile save, duplicate, create, 409, compare, reconfirm and reload');
}

async function checkDefaults(page, click, wait, shot, base, post) {
  const route = 'default-items', url = `${base}/api/${route}?limit=50&offset=`;
  const reads = [];
  const listen = req => { if (req.url().startsWith(base+'/api/') && !req.url().endsWith('/auth/me')) reads.push(req); };
  page.on('request',listen);
  await click('[data-section="defaults"]');
  await wait('.defaults #entries .empty');
  assert.equal(page.url(),base+'/admin/content?module=defaults');
  assert.equal(await page.innerText('#count'),'共 0 件');
  assert.equal(await page.innerText('#catalogVersion'),'目录版本 0');
  const publish = (id, name, category, type, quality, price, extra = {}) => post(route, {expectedRevision:0, item:{
    format:'arcadia-item', version:2,
    meta:{id,revision:1,world:'阿卡狄亚',category,tags:['探索','记忆'],point_price:0,redeem_price:price},
    item:{item_name:name,item_type:type,quantity:1,unit:'枚',quality,effect:[]},
    lore:{keywords:[]},display:{},...extra,
  }});
  const echo = await publish('base.echo-stone','回音石','道具','工具','非凡',12,{
    item:{item_name:'回音石',item_type:'工具',quantity:2,unit:'枚',quality:'非凡',effect:['记录周围的声音，最长一分钟。','轻敲两次，回放最近一段录音。'],origin:'北岸的月光集市'},
    lore:{keywords:['回音石','留声石'],mechanism_usage:'握在手心开始录音，松手停止。\n石面微微发亮时，可再次轻敲回放。',scenarios:'旅途中记录鸟鸣，归家后与朋友分享。'},
    display:{summary:'一枚能留住声音的蓝色晶石。',author_note:'适合收集沿途的声音。'},
  });
  await publish('base.moon','月光船票','纪念品','信物','稀有',20);
  await publish('base.north','北岸旅人手记','道具','书籍','普通',8);
  await publish('base.tide','潮汐钥匙','道具','钥匙','非凡',15);
  const newest = await post(route, {expectedRevision:1,item:{...echo.item,meta:{...echo.item.meta,revision:2}}});
  await page.reload(); await wait('#defaultDetail');
  assert.equal(await page.innerText('#modules [aria-pressed="true"]'),'主线道具');
  assert.match(await page.textContent('#catalogHint'),/主线道具库.*酒馆终端.*管理员面板.*发布.*编辑/);
  assert.equal(await page.innerText('#catalogVersion'),`目录版本 ${newest.version}`);
  assert.equal(await page.innerText('#count'),'共 4 件');
  assert.equal(await page.locator('#add, #books, #entryForm, #editor :is(input,textarea,select,button), #target, #remove, #save, #transfer, #reactions').count(),0);
  assert.doesNotMatch(await page.innerText('#panel'),/点赞|点踩|举报|删除|转移|保存到分区/);
  const detail = await page.innerText('#defaultDetail');
  for (const value of ['回音石','道具','工具','非凡','2 枚','12 狄隆','admin','阿卡狄亚','base.echo-stone','北岸的月光集市','留声石','松手停止','记录鸟鸣','收集沿途','只读',...echo.item.item.effect]) {
    assert.ok(detail.includes(value),`missing ${value}`);
  }
  assert.equal(await page.innerText('#defaultDetail dt:text-is("修订号") + dd'),'2');
  await shot('defaults');
  await shot('defaults-detail','#defaultDetail','#defaultDetail summary');
  await page.setViewportSize({width:390,height:844});
  await click('#entries button:has-text("月光船票")'); await wait('#defaultDetail h2:text-is("月光船票")');
  for (const [term, expected] of [['纪念品','月光船票'],['书籍','北岸旅人手记'],['道具 钥匙','潮汐钥匙'],['ADMIN ECHO-STONE','回音石']]) {
    await page.fill('#query',term);
    assert.deepEqual(await page.locator('#entries b').allTextContents(),[expected]);
    assert.equal(await page.innerText('#defaultDetail h2'),expected);
  }
  await page.fill('#query','无结果');
  assert.equal(await page.locator('#defaultDetail').count(),0);
  await page.fill('#query','');
  await page.setViewportSize({width:1440,height:900});
  // Real offset=50 and a unique type on page two. No private database access or UI writes.
  for (let i=0;i<46;i++) await publish(`demo.${i}`,`旅行手记 ${i}`,'道具','书籍','普通',1);
  await publish('z.last','星光邮笺','纪念品','礼物','稀有',0);
  await Promise.all([page.waitForResponse(url+50),click('#reload')]);
  await wait('#count:text-is("共 51 件")');
  await page.fill('#query','纪念品 礼物');
  assert.equal(await page.innerText('#defaultDetail h2'),'星光邮笺');
  assert.match(await page.innerText('#defaultDetail'),/0 狄隆/);
  // A simultaneous publication must not splice two versions or replace the last good result.
  await page.route(url+50, async r => {
    await publish('base.new','北岸来信','纪念品','信物','普通',5);
    await r.continue();
  }, {times:1});
  await click('#reload'); await wait('#error:has-text("主线道具库已变化")');
  assert.equal(await page.innerText('#defaultDetail h2'),'星光邮笺');
  assert.equal(await page.inputValue('#query'),'纪念品 礼物');
  // Exercise the bounded search fallback against real pages in this process's memory DB.
  for (let i=46;i<495;i++) await publish(`demo.${i}`,`旅行手记 ${i}`,'道具','书籍','普通',1);
  await click('#reload'); await wait('#count:text-is("共 501 件")');
  assert.equal(await page.locator('#entries button').count(),50);
  assert.match(await page.getAttribute('#query','placeholder'),/本页/);
  assert.equal(await page.innerText('#page'),'1 / 11');
  await click('#next'); await wait('#page:text-is("2 / 11")');
  await click('#prev'); await wait('#page:text-is("1 / 11")');
  page.off('request',listen);
  assert.ok(reads.every(req=>req.method()==='GET' && [url+0,url+50].includes(req.url())));
  await click('[data-section="worldbook"]'); await wait('#transfer');
  assert.deepEqual(await page.locator('#target option').allTextContents(),['创意工坊','审核队列']);
  assert.equal(await page.locator('#entries button').count(),4);
  console.log('PASS mainline items: published HTTP catalog, read-only, details, category/type search, version change, 501-item pagination and isolation');
}

async function checkVocabulary(page, click, wait, shot, base, post) {
  const url = `${base}/api/workshop/vocabulary`, route = 'admin/workshop/vocabulary';
  const input = '#vocabularyValue', submit = '#vocabularySubmit';
  const group = name => `button[data-group="${name}"]`;
  const checkGroups = async (key, current) => {
    await wait('#vocabularyGroups:not([inert]) [data-group]');
    const rows = await page.locator('.vocabulary-group').evaluateAll(els => els.map(el => ({
      name:el.querySelector('h2').textContent, quota:el.querySelector('small').textContent,
      words:[...el.querySelectorAll('.words .badge')].map(b => b.textContent),
      added:[...el.querySelectorAll('.words .teal')].map(b => b.textContent),
      disabled:el.querySelector('button').disabled,
    })));
    assert.deepEqual(rows, Object.entries(builtin[key]).map(([name, fixed]) => {
      const words = current[key][name], added = words.slice(fixed.length);
      assert.deepEqual(words.slice(0, fixed.length), fixed);
      return {name, quota:`已追加 ${added.length} / 20`, words, added, disabled:added.length === 20};
    }));
    assert.equal(await page.innerText('#vocabularyRevision'), `词库版本 ${current.revision}`);
  };
  const writes = [];
  const record = req => { if (req.url() === `${base}/api/${route}`) writes.push(req.postDataJSON()); };
  page.on('request', record);
  const send = async (kind, group, value, expectedRevision, status = 200) => {
    const [res] = await Promise.all([page.waitForResponse(`${base}/api/${route}`), click(submit)]);
    assert.equal(res.request().method(), 'POST');
    assert.deepEqual(res.request().postDataJSON(), {kind, group, value, expectedRevision});
    assert.equal(res.status(), status);
    if (status === 200) await page.locator('#vocabularyDialog').waitFor({state:'hidden'});
    else await wait('#vocabularyError:not(:empty)');
    return res.json();
  };
  const [initial] = await Promise.all([page.waitForResponse(url), click('#nav a[href="/admin/content?module=vocabulary"]')]);
  assert.equal(initial.request().method(), 'GET');
  let current = await initial.json();
  assert.ok(Number.isSafeInteger(current.revision));
  assert.deepEqual(current, {revision:current.revision,...builtin,itemTypeFilter:true});
  assert.match(await page.title(), /分类词库.*v2\.16/);
  assert.equal(await page.locator('#nav [aria-current] small').textContent(), '词库');
  assert.equal(await page.locator('#add, #entryForm, #modules').count(), 0);
  await checkGroups('types', current);
  await shot('vocabulary-types');
  await click(group('道具'));
  assert.ok(await page.isDisabled(submit));
  for (const invalid of ['器材A','星 图','星图、地图','图'.repeat(13),'工具','头饰']) {
    await page.fill(input, invalid);
    assert.ok(await page.isDisabled(submit), invalid);
    assert.ok(await page.innerText('#vocabularyError'));
  }
  await page.fill(input,'伞'); assert.ok(await page.isEnabled(submit));
  await click('#vocabularyCancel'); assert.deepEqual(writes, []);
  await click(group('道具')); assert.equal(await page.inputValue(input), '');
  await page.fill(input,'星图');
  current = await send('type','道具','星图',current.revision);
  assert.equal(current.types.道具.at(-1), '星图');
  await checkGroups('types', current);
  await click('[data-kind="tag"]'); await checkGroups('tagGroups', current);

  // Another session advances the revision while the admin has a name ready to submit.
  await page.setViewportSize({width:320,height:720});
  await click(group('用途')); await page.fill(input,'照明');
  const other = await post(route,{kind:'tag',group:'用途',value:'导航',expectedRevision:current.revision});
  await send('tag','用途','照明',current.revision,409);
  assert.match(await page.innerText('#vocabularyError'), /刷新.*重新确认/);
  assert.ok(await page.isHidden(submit));
  await shot('vocabulary-conflict');
  await page.route(url, r=>r.fulfill({status:503,json:{error:'暂时无法读取词库'}}), {times:1});
  await click('#vocabularyRefresh'); await wait('#vocabularyError:has-text("暂时无法读取词库")');
  assert.equal(await page.inputValue(input), '照明');
  await click('#vocabularyRefresh'); await wait('#vocabularyStatus:not(:empty)');
  assert.equal(await page.inputValue(input), '照明');
  assert.match(await page.innerText('#vocabularyCurrent'), /导航/);
  assert.equal(writes.length, 2, 'refresh must not retry the write');
  await checkGroups('tagGroups', other);
  current = await send('tag','用途','照明',other.revision);
  assert.deepEqual(current.tagGroups.用途.slice(-2), ['导航','照明']);

  for (const suffix of '一二三四五六七八九十甲乙丙丁戊己庚辛壬') {
    current = await post(route,{kind:'tag',group:'题材',value:'主题'+suffix,expectedRevision:current.revision});
  }
  await click('#reload'); await checkGroups('tagGroups', current);
  await page.setViewportSize({width:320,height:720});
  const last = '春夏秋冬日月星辰山川云海';
  await page.evaluate(() => scrollTo(0,document.documentElement.scrollHeight));
  assert.ok(await page.locator(group('题材')).evaluate(el => el.getBoundingClientRect().bottom <= document.querySelector('#nav').getBoundingClientRect().top));
  await click(group('题材')); await page.fill(input,last);
  assert.equal(await page.innerText('#vocabularyLength'), '12 / 12');
  assert.ok(await page.locator('#vocabularyCurrent').evaluate(el => el.lastElementChild.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom+1));
  assert.ok(await page.locator(submit).evaluate(el => el.getBoundingClientRect().bottom <= innerHeight));
  current = await send('tag','题材',last,current.revision);
  assert.ok(await page.isDisabled(group('题材')));
  assert.ok(await page.isEnabled(group('物品')));
  assert.equal(writes.length, 4);
  page.off('request', record);
  await page.reload(); await checkGroups('types', current);
  await click('[data-kind="tag"]'); await checkGroups('tagGroups', current);
  await page.evaluate(() => scrollTo(0,0));
  await shot('vocabulary-tags');
  console.log('PASS vocabulary: fixed groups, single additions, validation, cancel, 409, refresh/reconfirm, per-group cap and reload');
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
