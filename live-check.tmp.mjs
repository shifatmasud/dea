import puppeteer from 'puppeteer';
const url=process.argv[2];
const browser=await puppeteer.launch({args:['--no-sandbox','--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader']});
const page=await browser.newPage(); await page.setViewport({width:1280,height:800});
let reqs=0,bad=[],exc=[],cons=[];
page.on('response',r=>{reqs++; if(r.status()>=400)bad.push(r.status()+' '+new URL(r.url()).pathname)});
page.on('requestfailed',r=>bad.push('FAIL '+new URL(r.url()).pathname));
page.on('pageerror',e=>exc.push(String(e).slice(0,200)));
page.on('console',m=>{if(m.type()==='error')cons.push(m.text().slice(0,200))});
await page.goto(url,{waitUntil:'networkidle2',timeout:120000}).catch(e=>console.log('goto',e.message));
await new Promise(r=>setTimeout(r,15000));
const sig=await page.evaluate(()=>({title:document.title,text:document.body.innerText.slice(0,300),textLen:document.body.innerText.length,links:document.links.length,controls:document.querySelectorAll('button,input,select,textarea,a[href]').length,canvases:[...document.querySelectorAll('canvas')].map(c=>[c.clientWidth,c.clientHeight]),scrollH:document.documentElement.scrollHeight,innerH:innerHeight}));
console.log('before',JSON.stringify(sig),'reqs',reqs,'bad',bad.length,'exc',exc,'cons',cons.slice(0,5));
const before=reqs;
await page.mouse.click(640,695);
for(let i=0;i<12;i++){await new Promise(r=>setTimeout(r,10000));console.log('t+',(i+1)*10,'reqs',reqs,'new',reqs-before,'bad',bad.length,'exc',exc.length); if(reqs-before>50 && i>3) break;}
console.log('after reqs',reqs,'new',reqs-before,'bad',bad.slice(0,10),'exc',exc,'cons',cons.slice(0,5));
await page.screenshot({path:'/tmp/live-after-begin.png'});
await browser.close();
