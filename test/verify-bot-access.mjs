// node test/verify-bot-access.mjs <playwright/index.mjs> <chromium> [截图目录]
import assert from 'node:assert/strict';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHarness} from './console-helpers.js';
const {chromium}=await import(pathToFileURL(resolve(process.argv[2])));
const runtime={cfgBase:{},cfg:{}};
const h=await createHarness({webDist:resolve('web/dist'),deps:{getRuntime:()=>runtime}});
let browser;
try {
  const ids=['小满','小雨'].map((name,i)=>h.config.createBot({name,appId:'1000'+i,enabled:false}).id);
  const access={groupMode:'allowlist',c2cMode:'allowlist',groupAllow:['A'.repeat(32),'B'.repeat(32),'C'.repeat(32),'D'.repeat(32)],c2cAllow:['E'.repeat(32),'F'.repeat(32)]};
  runtime.cfg={access}; h.config.writeGlobalRaw({access});
  for (const kind of ['group','c2c']) for (const [i,id] of access[kind+'Allow'].entries()) {
    h.db.prepare('INSERT INTO sessions(bot_id,peer,session_id,created_at,updated_at) VALUES(?,?,?,1,1)').run(ids[i===access[kind+'Allow'].length-1?1:0],kind+':'+id,'fixture-'+kind+i);
  }
  await h.loginOk();
  browser=await chromium.launch({executablePath:process.argv[3]});
  const page=await browser.newPage({colorScheme:'light',viewport:{width:1440,height:920}});
  page.setDefaultTimeout(4500);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.context().addCookies([{name:'qqbot_console_sid',value:h.cookie.split('=')[1],url:h.baseUrl}]);
  await page.route('**/*',r=>new URL(r.request().url()).origin===h.baseUrl?r.continue():r.abort());
  await page.goto(h.baseUrl+'/#/system?tab=security&bot='+ids[0]);
  const panel=page.locator('.bot-access'); const bot=panel.locator('#access-bot');
  await panel.getByText('预览并拆分全部名单').waitFor();
  assert.equal(await bot.inputValue(),ids[0]);
  assert.equal(await panel.locator('.ba-id').count(),4);
  assert.ok(!(await panel.innerText()).includes(access.groupAllow[3]));
  assert.equal(await page.locator('.ba-global').evaluate(el=>el.open),false);
  await bot.selectOption(ids[1]);
  assert.equal(await panel.locator('.ba-id').count(),2);
  assert.ok(!(await panel.innerText()).includes(access.groupAllow[0]));
  await panel.getByText('预览并拆分全部名单').click();
  const dialog=page.getByRole('alertdialog');
  assert.equal(await dialog.locator('.ba-id').count(),6);
  await dialog.getByText('取消',{exact:true}).click();
  assert.equal(h.db.prepare("SELECT count(*) n FROM settings WHERE key='qq-access'").get().n,0);
  await panel.getByText('预览并拆分全部名单').click();
  await dialog.getByText('确认拆分',{exact:true}).click();
  await panel.locator('#ba-group').waitFor();
  await bot.selectOption(ids[0]);
  assert.equal(await panel.getByLabel('群聊访问策略').inputValue(),'allowlist');
  assert.ok(!(await panel.innerText()).includes(access.groupAllow[3]));
  await page.locator('.toast-close').first().click();
  for (const width of [1440,1024,390,360]) {
    await page.setViewportSize({width,height:960});
    await page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
    assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'panel overflow '+width);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'overflow '+width);
    if(process.argv[4] && [1440,390].includes(width))await panel.screenshot({path:join(process.argv[4],'access-'+width+'.png'),animations:'disabled'});
  }
  await panel.getByLabel('群聊访问策略').selectOption('disabled');
  assert.ok(await bot.isDisabled());
  await page.getByText('对话与限流',{exact:true}).first().click();
  await page.getByText('安全与访问',{exact:true}).first().click();
  await panel.getByText('保存当前机器人').waitFor();
  assert.equal(await panel.getByLabel('群聊访问策略').inputValue(),'disabled');
  await panel.getByText('保存当前机器人').click();
  await dialog.getByText('确认保存').click();
  await panel.getByText('已保存 · 已拒绝').waitFor();
  await bot.selectOption(ids[1]);
  assert.equal(await panel.getByLabel('群聊访问策略').inputValue(),'allowlist');
  assert.ok((await panel.innerText()).includes(access.groupAllow[3]));
  assert.deepEqual(h.config.getGlobalRaw().access,access);
  assert.deepEqual(errors,[]);
  console.log('Bot access OK: preview, split, cancel, no cross-bot edits, four widths');
} finally {await browser?.close();await h.close();}
