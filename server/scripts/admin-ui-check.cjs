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
const { version } = require('../package.json');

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
  const get = async path => {
    const response = await page.request.get(`${base}/api/${path}`, {maxRedirects:0});
    assert.equal(response.status(), 200, path);
    return response.json();
  };
  try {
    await once(child.stdout,'data',{signal:AbortSignal.timeout(8000)});
    const admin = await post('admin/login',{username:'admin',password});
    const asAdmin = (path, body) => post(path,body,admin.token);
    const players = {};
    const names = ['Moonlit','Mira','Sora','Vega','Orion','Lumen','daybreak','Traveler_0123456789abcdefghijklm'];
    const greetings = ['北岸的集市今天开放了，有人一起去吗？','刚刚整理了新的世界书。','想在工坊里找一张星图。','收到，稍后在钟楼见。'];
    for (const [index,username] of names.entries()) {
      const account = {username,password:randomUUID()};
      const ip = index === 7 ? '2001:db8:1234:abed:1345:6789:abcd:effe' : `192.0.2.${10+index}`;
      await post('auth/register',account,null,ip);
      if (index < greetings.length) {
        const {token} = await post('auth/login',account,null,ip);
        players[username] = (path, body) => post(path,body,token,ip);
        await players[username]('chat/messages',{content:greetings[index]});
      }
    }
    // Keep a legacy record separate from the editable workshop fixtures.
    const {item:legacy} = await asAdmin('admin/worldbook',{module:'worldbook',name:'旧版港口手稿',uid:'old-port',
      worldbookName:'旧版世界书',content:'仅保留在旧接口中的手稿。'});
    const workshop = ['远行者手记','海风旧信','月光集市','城门守望'];
    for (const [id,name] of workshop.entries()) {
      await asAdmin('admin/worldbook',{module:'workshop',name,uid:'arc-'+id,worldbookName:'阿卡狄亚',category:'商品',
        content:'海风从塔楼的窗边吹过。\n\n晨光初现，远处的港口传来第一声钟响。',
        strategy:{type:'selective',keys:['钟楼','港口']},position:{type:'after_character_definition',order:100}});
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
            const top = mobile || el.matches('#workshopDetail details') ? el.getBoundingClientRect().top + scrollY - 16 : 0;
            scrollTo(0, top);
          }, width < 700);
        }
        const layout = await page.evaluate(expectedVersion => ({
          width:document.documentElement.scrollWidth,
          icons:[...document.querySelectorAll('svg.ico')].filter(el=>el.getClientRects().length>0).some(el=>el.getBBox().width>0),
          version:document.title.endsWith(expectedVersion) && [...document.querySelectorAll('.version')].some(el=>el.offsetWidth && el.textContent===expectedVersion),
          fits:[...document.querySelectorAll(`.brand, #nav, #nav a, dialog[open], .words, #modules, #modules button,
            #defaultDetail, .defaults #entryForm, .defaults footer, .resident-form footer, #workshopDetail, #workshopRaw,
            #workshopMeta, #workshopDetail :is(.product-facts,.product-copy,.workshop-stats,ul,pre), .workshop-actions,
            .product-form, .product-form footer`)]
            .every(el=>el.scrollWidth <= el.clientWidth+1),
        }), `v${version}`);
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
            const {top,bottom,left,right,width,height} = el.getBoundingClientRect();
            return width > 0 && height > 0 && left >= 0 && right <= innerWidth + 1 &&
              top >= 0 && bottom <= document.querySelector('#nav').getBoundingClientRect().top;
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
    await click('#nav a[href="/admin/commission"]');
    await page.waitForFunction(() => !document.getElementById('saveCommission')?.disabled && document.getElementById('commissionTotal')?.textContent === '0');
    await page.fill('#repeatRedemptionPercent','25'); await click('#saveCommission');
    await page.waitForFunction(() => document.getElementById('notice')?.textContent === '抽成比例已保存');
    assert.equal((await get('admin/workshop/commission')).repeatRedemptionPercent,25);
    await shot('commission');
    await checkDefaults(page, click, wait, shot, base, asAdmin, get);
    await checkResidents(page, click, wait, shot, base, asAdmin);
    await checkWorkshop(page, click, wait, shot, base, get, workshop);
    await checkWorkshopProducts(page, click, wait, shot, base, get, players);
    assert.deepEqual((await get('admin/worldbook?module=worldbook')).items,[legacy], 'legacy worldbook changed');
    await checkVocabulary(page, click, wait, shot, base, asAdmin);
    await click('#nav a[href="/admin/chat"]');
    await wait('[data-status]'); await shot('chat');
    await click('[data-status="hidden"]'); await wait('[data-status="published"]'); await click('[data-status="published"]');
    await page.setViewportSize({width:390,height:844}); await click('#usersTab'); await wait('[data-mute]');
    await click('[data-mute]'); await page.fill('#reason','隔离测试'); await click('#muteSubmit'); await wait('[data-unmute]');
    await click('[data-unmute]'); await click('#yes'); await page.locator('[data-unmute]').waitFor({state:'hidden'});
    await checkChatSettings(page, click, wait, shot, base, asAdmin, get);
    await click('#logout'); await click('#yes'); await wait('#loginBtn');
    assert.deepEqual(errors,[]);
    console.log(`PASS admin v${version} login, users, actions, overview, editor, residents, defaults, workshop, review, delisted, vocabulary, chat, announcement, cleanup, logout, responsive layouts:`,output);
  } catch(e) {
    console.error(errors,await page?.locator('[role=alert]').allTextContents());
    await page?.screenshot({path:join(output,'failure.png')}).catch(()=>{}); throw e;
  } finally {
    await browser?.close();
    if (child.exitCode===null) {const exit=once(child,'exit');child.kill();await exit;}
  }
}

async function checkWorkshop(page, click, wait, shot, base, get, seeds) {
  const open = async section => {
    await click(`[data-section="${section}"]`);
    await wait(`#modules [data-section="${section}"][aria-pressed=true]`);
    await wait('#panel:not([inert]) #transfer');
    assert.equal(page.url(), `${base}/admin/content?module=${section}`);
    const options = await page.locator('#target option').evaluateAll(all => all.map(o => [o.value,o.textContent]));
    assert.deepEqual(options, section === 'workshop' ? [['review','审核队列']] : [['workshop','创意工坊']]);
    if (section !== 'delisted') await wait('#delist');
  };
  await open('workshop');
  assert.deepEqual((await page.locator('#entries b').allTextContents()).sort(), [...seeds].sort());
  await shot('content');
  await page.setViewportSize({width:390,height:844});
  await page.locator('#content').evaluate(el=>el.scrollIntoView({block:'center'}));
  assert.ok(await page.evaluate(()=>document.querySelector('#save').getBoundingClientRect().bottom <= document.querySelector('#nav').getBoundingClientRect().top));
  await page.setViewportSize({width:1440,height:900});
  await page.fill('#name','云港来信'); await page.fill('#uid','new-uid'); await page.uncheck('#enabled');
  await click('[data-section="review"]'); await click('#confirmDialog [value="cancel"]');
  assert.equal(await page.inputValue('#name'),'云港来信');
  const [save] = await Promise.all([page.waitForResponse(`${base}/api/admin/worldbook`), click('#save')]);
  assert.equal(save.status(),200);
  assert.equal(save.request().postDataJSON().module,'workshop');
  const {item} = await save.json();
  await wait('#entries button:has-text("云港来信")');
  await page.reload(); await click('#entries button:has-text("云港来信")');
  assert.equal(await page.isChecked('#enabled'),false); assert.equal(await page.inputValue('#uid'),'new-uid');
  await click('#addLegacy'); await page.fill('#name','重复编号'); await page.fill('#wb','阿卡狄亚'); await page.fill('#uid','new-uid'); await click('#save');
  await wait('#entryError:not(:empty)'); assert.match(await page.innerText('#entryError'),/UID/);
  await click('#cancel'); await click('#yes'); await wait('#transfer');
  await click('#entries button:has-text("云港来信")');

  const move = async targetModule => {
    if (targetModule !== 'delisted') assert.equal(await page.inputValue('#target'), targetModule);
    await click(targetModule === 'delisted' ? '#delist' : '#transfer'); await wait('#confirmDialog[open]');
    const [res] = await Promise.all([page.waitForResponse(`${base}/api/admin/worldbook/${item.id}/transfer`), click('#yes')]);
    assert.equal(res.status(),200);
    assert.equal(res.request().postDataJSON().targetModule,targetModule);
    assert.equal((await res.json()).item.moderationStatus, targetModule === 'workshop' ? 'published' : targetModule);
    await page.locator('#entries button:has-text("云港来信")').waitFor({state:'detached'});
    await open(targetModule);
    await click('#entries button:has-text("云港来信")');
    assert.equal(await page.inputValue('#uid'),'new-uid');
  };
  await move('review');
  assert.ok(await page.isHidden('#add'));
  assert.ok(await page.isHidden('#addLegacy'));
  const content = '钟楼旁的信箱每天傍晚收信。';
  await page.fill('#content',content);
  const [review] = await Promise.all([page.waitForResponse(`${base}/api/admin/worldbook`), click('#save')]);
  assert.equal(review.status(),200);
  assert.equal(review.request().postDataJSON().module,'review');
  assert.equal((await review.json()).item.moderationStatus,'review');
  await wait('#entryForm:not([inert]) #transfer');
  await move('workshop');
  await move('delisted');
  assert.ok(await page.isHidden('#add') && await page.isHidden('#addLegacy') && await page.isHidden('#delist'));
  await move('workshop');
  assert.equal(await page.inputValue('#content'),content);
  assert.equal(await page.locator('#entries button').count(),seeds.length);
  assert.deepEqual((await get('admin/worldbook?module=review')).items,[]);
  assert.deepEqual((await get('admin/worldbook?module=delisted')).items,[]);
  console.log('PASS legacy workshop seeds, edits, duplicate UID, review, delist, restore and single transfer target');
}

function workshopName({item}) {
  return `${item.item_type}：${item.item_name}`;
}

async function seedWorkshopProduct(players) {
  // The signature in an uploaded package is not the account that uploaded it.
  const pack = {
    format:'arcadia-item',version:2,
    meta:{id:'north.harbor.tide-brooch',revision:7,author:'云港观星社',world:'北岸群岛',category:'饰品',
      tags:['记忆','饰品','探索'],point_price:48,redeem_price:13},
    item:{item_name:'潮汐星盘胸针',item_type:'胸针',quality:'史诗',slot:'饰品',quantity:1,unit:'枚',
      form:'银色细环托着一片半透明的蓝釉，沿外缘刻有十二个月的星图。',wear_state:'别在外套领口',durability:'96/100',
      item_attr:'夜色中泛起柔和的蓝光',origin:'云港天文台的冬季开放日',price:'十六枚贝币',
      effect:['转动外圈，显示今晚第一颗升起的星。','轻触蓝釉，重现最近一次记录的海岸线。','合上星盘，微光渐渐熄灭。']},
    lore:{keywords:['潮汐星盘','蓝釉胸针'],mechanism_usage:'在能看见夜空的地方，把星盘上的小船转向北方，等待银环上的刻度逐一亮起。\n'
        +'沿着海岸散步时，轻触蓝釉便可留下一幅海湾的轮廓。再次轻触时，旧日的灯火会沿着银环缓缓浮现，直到最后一座灯塔熄灭。',
      scenarios:'在观星会结束后和同伴重温渡海的路线。',safety_override:'星图仅作纪念，不用于实际导航。',ai_directive:'描写釉面上星光的变化。',
      background:'每年冬至，天文台都会邀请岛上的孩子画下家乡的夜空。\r\n这枚胸针记录了第一届画展。',
      usage:'转动银环。',mechanism:'釉面保存一幅风景。',limitations:'只在夜间显示星图。'},
    display:{summary:'一枚装得下整片海湾的胸针。银环上刻着北岸的十二幅星图，每一幅都对应一封来自远方的信。',
      author_note:'愿你在陌生的海岸也能认出故乡的星空。',cover:'north-harbor-winter-observatory-commemorative-tide-brooch.png'},
  };
  const {item} = await players.Mira('worldbook/workshop',{createOnly:true,uid:'exhibit-2026-winter-017',worldbookName:'云港展品簿',
    name:workshopName(pack),category:'商品',enabled:false,content:JSON.stringify(pack),
    strategy:{type:'selective',keys:[pack.item.item_name,...pack.lore.keywords],caseSensitive:true},
    position:{type:'after_character_definition',order:137,depth:4}});
  const path = `worldbook/workshop/${item.id}/`;
  await players.Sora(path+'download',{}); await players.Sora(path+'like',{});
  await players.Vega(path+'dislike',{}); await players.Vega(path+'report',{});
  return {pack,id:item.id};
}

async function checkWorkshopProducts(page, click, wait, shot, base, get, players) {
  const {pack,id} = await seedWorkshopProduct(players);
  const route = 'admin/worldbook';
  const list = async section => (await get(`${route}?module=${section}`)).items;
  const moderation = section => section === 'workshop' ? 'published' : section;
  const reactions = async () => (await get(`${route}/${id}/reactions`)).reactions;
  const original = (await list('workshop')).find(i => i.id === id);
  const history = await reactions();
  assert.equal(original.authorName,'Mira');
  assert.deepEqual([original.downloadCount,original.likeCount,original.dislikeCount,original.reportCount],[1,1,1,1]);
  assert.deepEqual(history.map(r => `${r.username}:${r.reaction}`).sort(),['Sora:like','Vega:dislike','Vega:report']);

  // Re-read the joined account and actual reaction rows, including after a transfer.
  const stored = async (section, expected) => {
    const row = (await list(section)).find(i => i.id === id);
    assert.ok(row,`missing ${id} in ${section}`);
    const strategy = {...original.strategy,keys:[expected.item.item_name,...expected.lore.keywords]};
    assert.deepEqual({...row,content:JSON.parse(row.content)}, {...original,name:workshopName(expected),content:expected,
      strategy,moderationStatus:moderation(section),updatedAt:row.updatedAt});
    assert.equal((await get('workshop?limit=50')).items.some(i => i.id === id),section === 'workshop','public listing');
    assert.deepEqual(await reactions(),history);
    return row;
  };
  const writes = [];
  const listen = req => {
    if (req.url().startsWith(base+'/api/') && req.method() !== 'GET') writes.push(`${req.method()} ${req.url()}`);
  };
  page.on('request',listen);
  const write = async (button, suffix = '', status = 200, method = 'POST') => {
    assert.deepEqual(writes,[],'browsing, preview and cancellation must not write');
    const url = `${base}/api/${route}${suffix}`;
    const [res] = await Promise.all([page.waitForResponse(r => r.url() === url && r.request().method() === method),click(button)]);
    const data = await res.json();
    assert.equal(res.status(),status,data.error);
    assert.deepEqual(writes.splice(0),[`${method} ${url}`]);
    return {body:res.request().postDataJSON(),...data};
  };
  const detail = async ({meta,item,lore,display}, uploader) => {
    await wait(`#workshopDetail h2:text-is("${item.item_name}")`);
    for (const [label,value] of [['兑换权价格',`${meta.point_price} 狄隆`],['单次兑换价',`${meta.redeem_price} 狄隆`],
      ['上传者',uploader],['物品种类',meta.category],['物品类型',item.item_type]]) {
      assert.equal(await page.innerText(`#workshopDetail .product-facts dt:text-is("${label}") + dd`),value,label);
    }
    assert.ok((await page.innerText('#workshopDetail')).includes(display.summary));
    const copy = (await page.locator('#workshopDetail .product-copy').allTextContents()).join('\n');
    for (const value of [lore.mechanism_usage,display.author_note]) assert.ok(copy.includes(value),`missing ${value}`);
    assert.deepEqual(await page.locator('#workshopDetail ul li').allTextContents(),item.effect);
  };
  const pick = async (section, product) => {
    await wait(`#modules [data-section="${section}"][aria-pressed=true]`);
    await click(`#panel:not([inert]) #entries button:has-text("${workshopName(product)}")`);
    assert.equal(page.url(),`${base}/admin/content?module=${section}`);
    assert.equal(await page.innerText('#entries [aria-pressed=true] b'),workshopName(product));
    assert.equal(await page.innerText('#entries [aria-pressed=true] .badge'),{workshop:'已发布',review:'待审核',delisted:'已下架'}[section]);
    if (section !== 'workshop') assert.equal(await page.locator('#add:visible, #addLegacy:visible').count(),0);
    assert.equal(await page.isVisible('#delist'),section !== 'delisted');
    assert.ok(await page.isHidden('#target'));
    await wait('#transfer'); await detail(product,original.authorName);
    const activity = page.locator('#workshopDetail #workshopActivity');
    const meta = page.locator('#workshopDetail #workshopMeta'), json = page.locator('#workshopDetail #workshopRaw');
    for (const details of [activity,meta,json]) assert.equal(await details.getAttribute('open'),null);
    assert.deepEqual(await page.locator('#workshopDetail .workshop-stats span').allTextContents(),
      [`下载 ${original.downloadCount}`,'点赞 1','点踩 1','举报 1']);
    await activity.locator('summary').click(); await wait('#reactions:has-text("Sora")');
    assert.match(await activity.innerText(),/点赞：Sora\s+点踩：Vega\s+举报：Vega/);
    await activity.locator('summary').click();
    await meta.locator('summary').click();
    for (const value of [original.uid,original.worldbookName,product.meta.id,workshopName(product)]) {
      assert.ok((await meta.innerText()).includes(value),`missing ${value}`);
    }
    if (product === pack) await shot('workshop-meta','#workshopMeta','#workshopMeta summary');
    await meta.locator('summary').click();
    await json.locator('summary').click();
    const raw = await json.locator('pre').innerText();
    assert.match(raw,/\n\s+"/); assert.deepEqual(JSON.parse(raw),product);
    if (product === pack) await shot('workshop-raw','#workshopRaw','#workshopRaw summary');
    await json.locator('summary').click();
  };

  const field = key => page.locator(`#entryForm [name="${key}"]`);
  const tab = key => click(`#entryForm [data-product-tab="${key}"]`);
  const prices = async meta => {
    for (const key of ['point_price','redeem_price']) assert.equal(await field(key).inputValue(),String(meta[key]),key);
  };
  const preview = async (draft, uploader = original.authorName) => {
    await prices(draft.meta); await click('#previewDefault'); await wait('#publishDefault:enabled');
    await wait('#entryForm #workshopDetail'); await detail(draft,uploader);
    assert.deepEqual(writes,[],'preview must stay local');
  };
  const publish = async (section, previous, draft, status = 200) => {
    const {body,item} = await write('#publishDefault','',status);
    assert.equal(body.module,section);
    assert.equal(body.name,workshopName(draft));
    const product = JSON.parse(body.content);
    if (previous) {
      assert.equal(body.id,previous.id); assert.equal(body.ifUpdatedAt,previous.updatedAt);
      assert.deepEqual(product,draft);
    } else {
      assert.ok(!body.id); assert.equal(product.format,'arcadia-item'); assert.equal(product.version,2);
      assert.ok(product.meta.id); assert.equal(product.meta.revision,1);
      for (const [group,fields] of Object.entries(draft)) {
        for (const [key,value] of Object.entries(fields)) assert.deepEqual(product[group][key],value,`${group}.${key}`);
      }
    }
    if (status === 409) return wait('#entryError:not(:empty)');
    assert.equal(item.name,body.name); assert.deepEqual(JSON.parse(item.content),product);
    await wait('#editWorkshop'); await detail(draft,item.authorName);
    assert.equal(item.moderationStatus,moderation(section));
    if (previous) {
      assert.equal(item.id,previous.id); assert.notEqual(item.updatedAt,previous.updatedAt);
      return stored(section,draft);
    }
    assert.equal(item.authorName,'admin'); assert.ok(item.id && item.uid);
    assert.deepEqual((await list(section)).find(i => i.id === item.id),item);
    return item;
  };
  const transfer = async (from, to, product) => {
    await click(to === 'delisted' ? '#delist' : '#transfer'); await wait('#confirmDialog[open]');
    const {body,item} = await write('#yes',`/${id}/transfer`);
    assert.equal(body.targetModule,to); assert.equal(item.id,id);
    assert.equal(item.moderationStatus,moderation(to));
    await page.locator(`#entries button:has-text("${workshopName(product)}")`).waitFor({state:'detached'});
    assert.ok(!(await list(from)).some(i => i.id === id));
    await click(`[data-section="${to}"]`); await pick(to,product);
    return stored(to,product);
  };

  await page.reload(); await pick('workshop',pack);
  await wait('#addLegacy'); assert.equal((await page.innerText('#add')).trim(),'新建工坊道具');
  await shot('workshop-detail','#workshopDetail','#editWorkshop');
  await click('#delist'); await click('#confirmDialog [value=cancel]');
  await click('#editWorkshop'); await tab('item');
  assert.equal(await field('slot').inputValue(),pack.item.slot);
  const edited = {...pack,meta:{...pack.meta,revision:8,point_price:62},item:{...pack.item,item_name:'冬港潮汐星盘'}};
  await field('item_name').fill(edited.item.item_name);
  await tab('lore'); assert.equal(await field('mechanism_usage').inputValue(),pack.lore.mechanism_usage);
  await tab('display'); await prices(pack.meta);
  for (const [key,invalid] of [['point_price','-1'],['redeem_price','1.5']]) {
    await field(key).fill(invalid); await click('#previewDefault'); await wait('#entryError:not(:empty)');
    assert.ok(await page.isHidden('#publishDefault'));
    await field(key).fill(String(pack.meta[key]));
  }
  await field('point_price').fill(String(edited.meta.point_price));
  await shot('workshop-edit','#entryForm','#previewDefault');
  await preview(edited); await shot('workshop-preview','#entryForm','#publishDefault');
  // A download during preview must not be overwritten by an older count in the editor.
  await players.Vega(`worldbook/workshop/${id}/download`,{});
  original.downloadCount++;
  await page.setViewportSize({width:390,height:844});
  await publish('workshop',original,edited);
  await page.setViewportSize({width:1440,height:900});

  await transfer('workshop','delisted',edited);
  await shot('delisted-detail','#workshopDetail','#transfer');
  await transfer('delisted','workshop',edited);
  const pending = await transfer('workshop','review',edited);
  await shot('review-detail','#workshopDetail','#editWorkshop');
  const reviewed = {...edited,meta:{...edited.meta,revision:9,redeem_price:21},item:{...edited.item,item_type:'吊坠'},
    lore:{...edited.lore,mechanism_usage:edited.lore.mechanism_usage+'\n收好星盘前，把小船转回原位。'}};
  await click('#editWorkshop'); await tab('item'); await field('item_type').selectOption(reviewed.item.item_type);
  await tab('lore');
  await field('mechanism_usage').fill(reviewed.lore.mechanism_usage);
  await tab('display'); await prices(edited.meta);
  await field('redeem_price').fill(String(reviewed.meta.redeem_price));
  await preview(reviewed); await shot('review-preview','#entryForm','#publishDefault');
  await publish('review',pending,reviewed);
  await page.reload(); await pick('review',reviewed);
  await transfer('review','delisted',reviewed);
  await transfer('delisted','workshop',reviewed);
  await transfer('workshop','review',reviewed);
  const current = await transfer('review','workshop',reviewed);

  // The uploader edits the same entry independently after the admin has previewed it.
  const local = {...reviewed,meta:{...reviewed.meta,revision:10,point_price:75},
    display:{...reviewed.display,summary:'尚未保存的展览简介，保留在管理员草稿中。'}};
  await click('#editWorkshop'); await tab('display');
  await field('point_price').fill(String(local.meta.point_price)); await field('summary').fill(local.display.summary);
  await preview(local);
  const remote = {...reviewed,meta:{...reviewed.meta,revision:10},display:{...reviewed.display,summary:'观星社补充了展览开放时间。'}};
  await players.Mira('worldbook/workshop',{...current,ifUpdatedAt:current.updatedAt,content:JSON.stringify(remote)});
  await publish('workshop',current,local,409);
  await detail(local,original.authorName); await shot('workshop-conflict','#entryError','#backDefault');
  await click('#backDefault'); await tab('display'); await prices(local.meta);
  assert.equal(await field('summary').inputValue(),local.display.summary);
  await click('#cancelDefault'); await click('#confirmDialog #yes'); await wait('#editWorkshop');
  await page.reload(); await pick('workshop',remote); await stored('workshop',remote);

  const souvenir = {
    meta:{category:'纪念品',world:'北岸群岛',tags:['收藏'],point_price:19,redeem_price:3},
    item:{item_name:'灯塔节折页明信片',item_type:'收藏品',quality:'稀有',quantity:2,unit:'张',
      effect:['展开折页，重现灯塔节当晚的剪影。','沿折线合上，灯火依次熄灭。']},
    lore:{keywords:['灯塔节','折页'],mechanism_usage:'从左向右慢慢展开明信片，纸面上的小船便会经过一座座点亮的灯塔。\n在最后一页写下寄语，把这段旅程留给收信的人。'},
    display:{summary:'一对可以寄给远方朋友的折页明信片。',author_note:'把其中一张寄给未来的自己，记下此刻的海风与灯火。'},
  };
  await click('#add'); await tab('item');
  await field('category').selectOption(souvenir.meta.category);
  await field('item_type').selectOption(souvenir.item.item_type); await field('quality').selectOption(souvenir.item.quality);
  for (const key of ['item_name','quantity','unit']) await field(key).fill(String(souvenir.item[key]));
  await field('effect').fill(souvenir.item.effect.join('\n'));
  await shot('workshop-new','#entryForm','#previewDefault');
  await tab('lore'); await field('keywords').fill(souvenir.lore.keywords.join('\n'));
  await field('mechanism_usage').fill(souvenir.lore.mechanism_usage);
  await tab('display');
  for (const key of ['world','point_price','redeem_price']) await field(key).fill(String(souvenir.meta[key]));
  for (const [key,value] of Object.entries(souvenir.display)) await field(key).fill(value);
  await page.check('#entryForm [name=tags][value="收藏"]');
  await preview(souvenir,'admin');
  const created = await publish('workshop',null,souvenir);
  await page.reload(); await click(`#entries button:has-text("${created.name}")`); await detail(souvenir,'admin');
  await click('#remove'); await wait('#confirmDialog[open]');
  assert.ok((await write('#yes',`/${created.id}`,200,'DELETE')).ok);
  await page.locator(`#entries button:has-text("${created.name}")`).waitFor({state:'detached'});
  assert.ok(!(await list('workshop')).some(i => i.id === created.id));
  assert.deepEqual(await list('review'),[]); assert.deepEqual(await list('delisted'),[]);
  await stored('workshop',remote);
  page.off('request',listen); assert.deepEqual(writes,[]);
  console.log('PASS workshop v2: details, prices, edit, review, delist, restore, interactions, 409 draft, create and delete');
}

async function checkResidents(page, click, wait, shot, base, post) {
  const path = 'resident-entries', url = `${base}/api/${path}`;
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
  const draft = '使用终端查阅委托，完成后可领取狄隆。\n{{user}} 的物品以本地记录为准。';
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
    ['#content',['   ','\t分隔','{{macro}}<b>','字'.repeat(6001)],'𠀋'.repeat(6000)],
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

async function checkDefaults(page, click, wait, shot, base, post, get) {
  const route = 'default-items', endpoint = `${base}/api/${route}`;
  const reads = [], writes = [];
  const listen = req => {
    if (!req.url().startsWith(base+'/api/')) return;
    if (req.method() === 'GET') reads.push(new URL(req.url()));
    else writes.push(req.url());
  };
  page.on('request',listen);
  const landing = async () => {
    await wait('.defaults #entries .empty');
    assert.equal(page.url(),base+'/admin/content?module=defaults');
    assert.deepEqual(await page.locator('#modules button').evaluateAll(all => all.map(b => [b.dataset.section,b.textContent.trim()])),
      [['defaults','主线道具'],['resident','常驻条目'],['workshop','创意工坊'],['review','审核队列'],['delisted','已下架']]);
    assert.equal(await page.locator('[data-section="worldbook"], a[href*="module=worldbook"]').count(),0);
    assert.equal((await page.innerText('#add')).trim(),'新建主线道具');
  };
  await click('#nav a:is([href="/admin/content"],[href="/admin/content?module=defaults"])');
  await landing();
  // A bare link and an obsolete bookmark must not open the legacy editor.
  await page.goto(base+'/admin/content'); await landing();
  await page.goto(base+'/admin/content?module=worldbook'); await landing();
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
  assert.equal((await page.innerText('#editDefault')).trim(),'编辑道具');
  assert.equal(await page.innerText('#catalogVersion'),`目录版本 ${newest.version}`);
  assert.equal(await page.innerText('#count'),'共 4 件');
  assert.equal(await page.locator('#books, #entryForm, #target, #remove, #save, #transfer, #reactions').count(),0);
  assert.doesNotMatch(await page.innerText('#panel'),/点赞|点踩|举报|删除|转移|保存到分区/);
  const detail = await page.innerText('#defaultDetail');
  for (const value of ['回音石','道具','工具','非凡','2 枚','12 狄隆','admin','阿卡狄亚','base.echo-stone','北岸的月光集市','留声石','松手停止','记录鸟鸣','收集沿途',...echo.item.item.effect]) {
    assert.ok(detail.includes(value),`missing ${value}`);
  }
  assert.equal(await page.innerText('#defaultDetail dt:text-is("修订号") + dd'),'2');
  await shot('defaults');
  await shot('defaults-detail','#defaultDetail','#editDefault');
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
  assert.equal(writes.length,0,'browsing must not write');
  await checkDefaultEditor(page, click, wait, shot, endpoint, post, get, writes);

  // Four seeds plus one UI creation. Keep a unique type on the real second page.
  for (let i=5;i<50;i++) await publish(`demo.${i}`,`旅行手记 ${i}`,'道具','书籍','普通',1);
  await publish('z.last','星光邮笺','纪念品','礼物','稀有',0);
  const secondPage = u => u.origin === base && u.pathname === '/api/default-items' && u.searchParams.get('offset') === '50';
  await Promise.all([page.waitForResponse(r => secondPage(new URL(r.url()))),click('#reload')]);
  await wait('#count:text-is("共 51 件")');
  await page.fill('#query','纪念品 礼物');
  assert.equal(await page.innerText('#defaultDetail h2'),'星光邮笺');
  assert.match(await page.innerText('#defaultDetail'),/0 狄隆/);
  // A simultaneous publication must not splice two versions or replace the last good result.
  await page.route(secondPage, async r => {
    await publish('base.new','北岸来信','纪念品','信物','普通',5);
    await r.continue();
  }, {times:1});
  await click('#reload'); await wait('#error:has-text("主线道具库已变化")');
  assert.equal(await page.innerText('#defaultDetail h2'),'星光邮笺');
  assert.equal(await page.inputValue('#query'),'纪念品 礼物');
  // Exercise the bounded search fallback against real pages in this process's memory DB.
  for (let i=52;i<501;i++) await publish(`demo.${i}`,`旅行手记 ${i}`,'道具','书籍','普通',1);
  await click('#reload'); await wait('#count:text-is("共 501 件")');
  assert.equal(await page.locator('#entries button').count(),50);
  assert.match(await page.getAttribute('#query','placeholder'),/本页/);
  assert.equal(await page.innerText('#page'),'1 / 11');
  await click('#next'); await wait('#page:text-is("2 / 11")');
  await click('#prev'); await wait('#page:text-is("1 / 11")');
  // The first 50 change after a concurrent insertion. An update must follow its ID.
  const last = await page.locator('#entries button').last().locator('b').innerText();
  await page.locator('#entries button').last().click();
  await click('#editDefault');
  await page.fill('#entryForm [name=origin]','第二页仍能找到');
  await click('#next'); await click('#confirmDialog [value=cancel]');
  assert.equal(await page.inputValue('#entryForm [name=origin]'),'第二页仍能找到');
  await publish('a.first','晨光信笺','纪念品','礼物','稀有',1);
  await click('#previewDefault'); await click('#publishDefault');
  await wait('#page:text-is("2 / 11")'); await wait('#editDefault');
  assert.equal(await page.innerText('#defaultDetail h2'), last);
  assert.equal(await page.innerText('#entries [aria-pressed=true] b'),last);
  assert.match(await page.innerText('#defaultDetail'),/第二页仍能找到/);
  page.off('request',listen);
  for (const u of reads) {
    if (['/api/auth/me','/api/workshop/vocabulary'].includes(u.pathname)) continue;
    assert.equal(u.pathname,'/api/default-items',u.href);
    assert.ok(['0','50'].includes(u.searchParams.get('offset') || '0'),u.href);
  }
  assert.equal(writes.length,5,'only the five explicit publication attempts may write');
  console.log('PASS mainline items: landing, details, category/type search, version change, 501-item pagination and isolation');
}

async function checkDefaultEditor(page, click, wait, shot, endpoint, post, get, writes) {
  const catalog = () => get('default-items?limit=50&offset=0');
  let saved = await catalog(), attempts = 0;
  const unchanged = async () => {
    assert.deepEqual(await catalog(),saved,'the published catalog changed');
    assert.equal(writes.length,attempts,'unexpected write outside an explicit publish');
  };
  const field = key => page.locator(`#entryForm [name="${key}"]`);
  const tab = key => click(`#entryForm [data-product-tab="${key}"]`);
  const values = async (fields, fill = false) => {
    for (const [key,value] of Object.entries(fields)) {
      const input = field(key);
      const text = Array.isArray(value) ? value.join('\n') : String(value);
      if (fill && await input.inputValue() !== text) {
        if (await input.evaluate(el => el.tagName === 'SELECT')) await input.selectOption(text);
        else await input.fill(text);
      }
      assert.equal(await input.inputValue(),text,key);
    }
  };
  // Read the same controls again after tab changes, returning from preview and reloading.
  const form = async ({meta,item,lore,display}, fill = false) => {
    await tab('item');
    await values({category:meta.category,...item,slot:item.slot === '无具体部位' ? '' : item.slot || ''},fill);
    await tab('lore'); await values(lore,fill);
    await tab('display');
    await values({world:meta.world,redeem_price:meta.redeem_price,...display},fill);
    const selected = () => page.locator('#entryForm [name=tags]:checked').evaluateAll(all => all.map(el => el.value).sort());
    if (fill) {
      for (const tag of await selected()) {
        if (!meta.tags.includes(tag)) await page.uncheck(`#entryForm [name=tags][value="${tag}"]`);
      }
      for (const tag of meta.tags) await page.check(`#entryForm [name=tags][value="${tag}"]`);
    }
    assert.deepEqual(await selected(),[...meta.tags].sort());
  };
  const cancel = async () => {
    await click('#cancelDefault'); await wait('#confirmDialog[open]'); await click('#yes');
    await page.locator('#entryForm').waitFor({state:'hidden'});
    await wait('#editDefault'); await unchanged();
  };
  const checkPreview = async draft => {
    await wait('#backDefault:enabled');
    assert.equal(await page.innerText('#defaultDetail h2'),draft.item.item_name);
    const detail = await page.innerText('#defaultDetail');
    for (const value of [...draft.item.effect,...draft.lore.keywords,draft.display.summary]) {
      assert.ok(detail.includes(value),`preview missing ${value}`);
    }
    await unchanged();
  };
  const preview = async draft => {
    await click('#previewDefault'); await wait('#publishDefault:enabled'); await checkPreview(draft);
  };
  const publish = async (draft, previous, error) => {
    const revision = previous?.meta.revision ?? 0;
    const [res] = await Promise.all([
      page.waitForResponse(r => r.url() === endpoint && r.request().method() === 'POST'),
      click('#publishDefault'),
    ]);
    const data = await res.json();
    assert.equal(res.status(),error ? 409 : 200,data.error);
    attempts++;
    assert.equal(writes.length,attempts,'publish must send exactly one request');
    assert.equal(writes.at(-1),endpoint);
    const {expectedRevision,item:pack} = res.request().postDataJSON();
    assert.equal(expectedRevision,revision);
    assert.equal(pack.format,'arcadia-item'); assert.equal(pack.version,2);
    assert.match(pack.meta.id,/^[\w.-]{1,96}$/);
    if (previous) assert.equal(pack.meta.id,previous.meta.id);
    assert.equal(pack.meta.revision,revision+1);
    assert.equal(pack.meta.point_price,0);
    for (const [group,fields] of Object.entries(draft)) {
      for (const [key,value] of Object.entries(fields)) {
        if (key === 'tags') assert.deepEqual([...pack.meta.tags].sort(),[...value].sort());
        else assert.deepEqual(pack[group][key],value,`${group}.${key}`);
      }
    }
    if (error) {
      assert.match(data.error,error);
      await wait('#entryError:not(:empty)'); await checkPreview(draft);
      return;
    }
    assert.deepEqual(data.item,{...pack,meta:{...pack.meta,author:'admin'}});
    assert.equal(data.version,saved.version+1);
    await wait(`#catalogVersion:text-is("目录版本 ${data.version}")`);
    await wait(`#defaultDetail h2:text-is("${draft.item.item_name}")`);
    await wait('#editDefault');
    const current = await catalog();
    assert.equal(current.version,data.version);
    assert.equal(current.total,saved.total+(previous ? 0 : 1));
    assert.deepEqual(current.items.find(p => p.meta.id === pack.meta.id),data.item);
    saved = current;
    return data.item;
  };

  await click('#entries button:has-text("回音石")'); await click('#editDefault');
  await values({item_name:'回音石',item_type:'工具',quantity:2});
  await field('item_name').fill('未发布的回音石');
  await page.fill('#query','月光船票');
  assert.deepEqual(await page.locator('#entries b').allTextContents(),['月光船票']);
  await values({item_name:'未发布的回音石',quantity:2});
  for (const action of ['#entries button','#reload','#add','[data-section=resident]','#logout','#cancelDefault']) {
    await click(action); await click('#confirmDialog[open] [value=cancel]');
    await values({item_name:'未发布的回音石',quantity:2});
  }
  await page.fill('#query','');
  await cancel();
  await click('#entries button:has-text("回音石")'); await wait('#defaultDetail h2:text-is("回音石")');

  await click('#add'); await wait('#entryForm [name=item_name]');
  assert.deepEqual(await page.locator('#entryForm [data-product-tab]').evaluateAll(all => all.map(el => el.dataset.productTab)),
    ['item','lore','display']);
  await values({item_name:'',category:'道具',item_type:'',slot:'',quantity:1,quality:'普通'});
  await click('#previewDefault'); await wait('#entryError:has-text("物品名称")');
  await field('item_name').fill('旅行日志');
  await click('#previewDefault'); await wait('#entryError:has-text("物品类型")');
  await field('item_type').selectOption('工具'); await field('effect').fill('两条；效果');
  await click('#previewDefault'); await wait('#entryError:has-text("分号")');
  await unchanged();
  await tab('display'); await values({redeem_price:0});
  const lamp = {
    meta:{category:'道具',world:'北岸',tags:['探索','记忆'],redeem_price:0},
    item:{item_name:'引航雾灯',item_type:'工具',quality:'普通',quantity:3,unit:'盏',effect:['照亮脚下的小路。','标记最近的码头。']},
    lore:{keywords:['雾灯','引航'],mechanism_usage:'转动灯罩。\n松手后保持亮度。'},
    display:{summary:'给夜航者的便携灯。',author_note:'记得按时归还。',cover:'lamp.png'},
  };
  await form(lamp,true); await tab('item');
  await shot('defaults-new','#entryForm','#previewDefault');
  await preview(lamp); await click('#backDefault'); await form(lamp);
  await preview(lamp);
  await page.setViewportSize({width:390,height:844});
  const created = await publish(lamp);
  await page.setViewportSize({width:1440,height:900});
  await page.reload(); await click('#entries button:has-text("引航雾灯")');
  await click('#editDefault'); await form(lamp);

  const brooch = {
    meta:{category:'饰品',world:'云港',tags:['饰品','魔法'],redeem_price:37},
    item:{item_name:'星辉胸针',item_type:'胸针',quality:'史诗',slot:'无具体部位',quantity:1,unit:'枚',
      form:'由 {{user}} 的愿望凝成',wear_state:'别在衣襟',durability:'98',item_attr:'微光',origin:'云港灯塔',price:'十枚银币',
      effect:['{{user}} 触碰时发出柔光。','靠近港口时闪烁。']},
    lore:{keywords:['星辉','领针'],mechanism_usage:'轻触 {{user}} 的星芒。\n再次触碰即可熄灭。',scenarios:'夜间进港。',
      safety_override:'白昼不发光。',ai_directive:'仅在佩戴时描述光芒。'},
    display:{summary:'指引归途的胸针。',author_note:'献给每一位旅人。',cover:'star.png'},
  };
  const duplicate = {...brooch,item:{...brooch.item,item_name:'月光船票'}};
  await form(duplicate,true);
  await shot('defaults-display','#entryForm','#previewDefault');
  await preview(duplicate); await publish(duplicate,created,/同名/);
  assert.match(await page.innerText('#entryError'),/同名/);
  await click('#backDefault'); await form(duplicate);
  await tab('item'); await field('item_name').fill(brooch.item.item_name);
  await tab('lore'); await shot('defaults-lore','#entryForm','#previewDefault');
  await preview(brooch); await shot('defaults-preview','#entryForm','#publishDefault');
  const edited = await publish(brooch,created);
  await page.reload(); await click('#entries button:has-text("星辉胸针")');
  assert.equal(await page.innerText('#defaultDetail dt:text-is("修订号") + dd'),'2');
  await click('#editDefault'); await form(brooch);

  // Advance the same ID via a second authenticated HTTP client while preview is open.
  const local = {...brooch,lore:{...brooch.lore,mechanism_usage:'草稿中保留的用法，适用于 {{user}}。\n不覆盖新版。'}};
  await tab('lore'); await field('mechanism_usage').fill(local.lore.mechanism_usage);
  await preview(local);
  const other = await post('default-items',{expectedRevision:2,item:{...edited,meta:{...edited.meta,revision:3},
    lore:{...edited.lore,mechanism_usage:'另一位管理员发布的用法。'}}});
  assert.equal(other.version,saved.version+1);
  saved = await catalog();
  assert.deepEqual(saved.items.find(p => p.meta.id === edited.meta.id),other.item);
  await publish(local,edited,/修订号/);
  await wait('#compareDefault:enabled');
  assert.equal((await page.innerText('#compareDefault')).trim(),'核对新版');
  await shot('defaults-conflict','#entryError','#backDefault');
  await click('#backDefault'); await form(local);
  await click('#previewDefault'); await click('#compareDefault'); await wait('#defaultConflict[open]');
  const diff = page.locator('#defaultConflict fieldset');
  assert.equal(await diff.count(),1);
  assert.ok((await diff.innerText()).includes(other.item.lore.mechanism_usage));
  assert.ok((await diff.innerText()).includes(local.lore.mechanism_usage));
  await shot('defaults-compare');
  await click('#defaultConflict [value=draft]'); await click('#defaultConflict [value=apply]');
  await wait('#entryForm:not([inert]) #previewDefault'); await form(local); await unchanged();
  await preview(local); assert.equal(await page.innerText('#defaultDetail dt:text-is("修订号") + dd'),'4');
  await click('#backDefault'); await cancel();
  await page.reload(); await click('#entries button:has-text("星辉胸针")');
  assert.ok((await page.innerText('#defaultDetail')).includes(other.item.lore.mechanism_usage));
  console.log('PASS mainline editor: cancel, filtered draft, preview, create, full revision, duplicate, stale draft and reload');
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
  assert.equal(await page.title(), `分类词库 · 阿卡狄亚工坊 v${version}`);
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

async function checkChatSettings(page, click, wait, shot, base, post, get) {
  const ready = () => wait('#announcementFields:enabled');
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
