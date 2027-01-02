import chauffeurMark from "../../app/src-tauri/icons/source.svg" with { type: "text" };

// Unprivileged loopback page: no Tauri capabilities, fonts or remote assets.
const head = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Chauffeur · Mobile</title>
<style>
:root{color-scheme:dark;--bg:#0f0f11;--panel:#17171b;--line:#29292f;--text:#e4e4e7;--muted:#94949e;--accent:#8886ff}*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;background:var(--bg);color:var(--text);font:13px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}main{width:min(100%,660px);margin:auto;padding:30px 28px 24px}.brand{display:flex;align-items:center;gap:9px;font-weight:600;font-size:13px;letter-spacing:-.2px}.mark{width:36px;height:36px;flex:none}.mark svg{display:block;width:100%;height:100%}.brand span:last-child{color:var(--muted);font-weight:400}h1{font-size:23px;letter-spacing:-.7px;line-height:1.25;margin:28px 0 8px;font-weight:600}p{color:var(--muted);line-height:1.6;margin:0}.card{margin-top:23px;border:1px solid var(--line);background:var(--panel);border-radius:12px;overflow:hidden}.card-head{padding:13px 16px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--line);font-size:12px}.badge{font-size:11px;display:inline-flex;align-items:center;gap:6px;color:var(--muted)}.dot{height:5px;width:5px;border-radius:50%;background:#686873}.badge.active{color:#aaa7ff}.badge.active .dot{background:var(--accent)}.body{padding:22px;display:flex;flex-direction:column;align-items:center;text-align:center;gap:14px}.visual{width:248px;height:248px;display:grid;place-items:center;border-radius:10px;border:1px dashed #383840;background:#121215}.visual:has(img:not([hidden])){border:0;background:#fff}.visual svg{color:#64616f}#qr{width:248px;height:248px;border-radius:9px}button{font:inherit;cursor:pointer;border:1px solid var(--line);border-radius:6px;padding:7px 11px;color:var(--text);background:#222228;transition:background .15s}button:hover{background:#2c2c34}button:focus-visible{outline:2px solid var(--accent);outline-offset:3px}button:disabled{opacity:.45;cursor:default}.primary{background:#7773e9;color:#fff;border-color:#8580f4;font-weight:500}.primary:hover{background:#8580f4}.body p{max-width:420px;font-size:12px}.steps{border-top:1px solid var(--line);padding:13px 16px;display:flex;gap:18px;font-size:11px;color:var(--muted)}.step{display:flex;align-items:center;gap:7px}.num{width:17px;height:17px;display:grid;place-items:center;border:1px solid #34343c;border-radius:50%;font-size:10px}#peer{max-width:100%;overflow-wrap:anywhere;text-align:left;font:10px ui-monospace,SFMono-Regular,monospace;color:#aaa8c2;background:#111114;padding:10px;border-radius:6px;user-select:all}h2{font-weight:500;font-size:11px;letter-spacing:.7px;text-transform:uppercase;color:var(--muted);margin:26px 0 10px}.device{padding:13px 0;display:flex;align-items:center;gap:11px;border-bottom:1px solid #232329}.device-icon{width:32px;height:36px;display:grid;place-items:center;border:1px solid var(--line);border-radius:8px;color:#a19fae}.device-main{flex:1;min-width:0}.device-name{font-size:12px;display:flex;gap:9px;align-items:center}.device-meta{font-size:10px;margin-top:4px;color:#767580}.remove{background:none;border:0;padding:6px 0;font-size:11px;color:var(--muted)}.remove:hover{background:none;color:#e49b9b}.device-asked{font-size:11px;margin-top:6px}.danger{font-size:11px;color:#e49b9b;border-color:#5c3539}.danger:hover{background:#3a2226}.security{display:flex;gap:9px;border-top:1px solid var(--line);padding-top:16px;margin-top:25px}.security svg{flex:none;color:#81808d;margin-top:2px}.security p{font-size:11px}.empty{font-size:12px;padding:9px 0}#timer{font:10px ui-monospace,monospace;color:var(--muted)}#revoke,.quiet{font-size:11px;background:none;border:0;color:var(--muted)}.quiet:hover{background:none;color:var(--text)}#code{width:min(100%,420px);padding:8px 10px;border:1px solid var(--line);border-radius:6px;background:#111114;color:#aaa8c2;font:10px ui-monospace,SFMono-Regular,monospace}#copied:empty{position:absolute}@media(max-width:400px){main{padding:22px 18px}.steps{gap:10px;flex-wrap:wrap}}
</style>`;
const brand = `<div class="brand"><div class="mark" aria-hidden="true">${chauffeurMark}</div>Chauffeur <span>/ Mobile</span></div>`;
/** The page opened without a key: nothing of the phones nor of a code, and no script. */
export const closedHtml = `${head}<main>${brand}
<h1>Open this page from Chauffeur</h1><p>In Chauffeur, go to Settings › Connections and choose “Connect phone”. The page opens from there each time, and works in that window only.</p>
<div lang="fr"><h1>Ouvrez cette page depuis Chauffeur</h1><p>Dans Chauffeur, allez dans Settings › Connections et choisissez « Connect phone ». La page s’ouvre de là à chaque fois, et ne fonctionne que dans cette fenêtre.</p></div></main></html>`;
/** `page`: what the script shows with each of its requests (`PageDoor`). */
export function pairingHtml(daemonMode: boolean, page: string, script: string) { return `${head}<meta name="chauffeur-page" content="${page}"><main data-proof="${!daemonMode}">${brand}
<h1 data-i18n="title">Connect your phone</h1><p data-i18n="subtitle">Keep your agents within reach, wherever you are.</p>
<section class="card"><div class="card-head"><span data-i18n="pairing">Pair a device</span><span class="badge" id="badge"><i class="dot"></i><span id="phase"></span></span></div><div class="body">
<div class="visual"><svg id="placeholder" width="40" height="54" viewBox="0 0 40 54" fill="none" aria-hidden="true"><rect x="6" y="2" width="28" height="50" rx="6" stroke="currentColor" stroke-width="1.5"/><path d="M16 7h8M18 46h4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg><img id="qr" alt="One-time pairing code" hidden></div>
<p id="status" aria-live="polite"></p><span id="timer" hidden></span><button class="primary" id="generate" data-i18n="generate">Generate QR code</button><button class="quiet" id="copy" hidden data-i18n="copy">Can’t scan? Copy the code</button><input id="code" readonly hidden><p id="copied" role="status"></p><p id="peer" hidden></p><button class="primary" id="approve" hidden data-i18n="approve">Approve this phone</button><button id="revoke" hidden data-i18n="cancel">Cancel connection</button></div><div class="steps"><span class="step"><span class="num">1</span><span data-i18n="step1">Open Chauffeur on your phone</span></span><span class="step"><span class="num">2</span><span data-i18n="step2">Scan QR code</span></span><span class="step"><span class="num">3</span><span data-i18n="step3">Approve on this computer</span></span></div></section>
<section><h2 data-i18n="devices">Your devices</h2><div id="devices"></div></section><div class="security"><svg width="14" height="16" viewBox="0 0 14 16" fill="none" aria-hidden="true"><rect x="2" y="7" width="10" height="8" rx="2" stroke="currentColor"/><path d="M4 7V4a3 3 0 0 1 6 0v3" stroke="currentColor"/></svg><p data-i18n="security">End-to-end encrypted. Approve only a phone you recognize. Paired phones reconnect automatically.</p></div></main><script>${script}</script></html>`; }
/** `explanations`: what each refusal of the relay means, in English then in French. */
export const pairingScript = (explanations: Record<string, readonly string[]>) => `
// What this page was given is kept here only: out of the document, and the key out of the address.
const given=document.querySelector('meta[name=chauffeur-page]');const page=given.content;given.remove();history.replaceState(null,'','/');
// A host that started again no longer knows this page: there, it says to open it from Chauffeur.
async function ask(path,init){const answer=await fetch(path,{...init,headers:{'x-chauffeur-page':page}});if(answer.status===401){location.replace('/');throw Error('reopen')}return answer}
const fr=navigator.language.startsWith('fr');const words={en:{phone:'Phone',title:'Connect your phone',subtitle:'Keep your agents within reach, wherever you are.',pairing:'Pair a device',generate:'Generate QR code',refresh:'New QR code',approve:'Approve this phone',cancel:'Cancel connection',step1:'Open Chauffeur on your phone',step2:'Scan QR code',step3:'Approve on this computer',devices:'Your devices',security:'End-to-end encrypted. Approve only a phone you recognize. Paired phones reconnect automatically.',idle:'Ready',scanning:'Awaiting scan',approval:'Verify identity',paired:'Paired',connected:'Connected',empty:'No paired devices yet.',instruction:'On your phone, tap “Connect a computer”, then “Scan QR code”.',getApp:'No app yet? Get it at chauffeur.askdialog.com/phone.',copy:'Can’t scan? Copy the code',copied:'Copied. On your phone, tap “Enter the connection code” and paste it there.',copyByHand:'Copy this code, then paste it on your phone under “Enter the connection code”.',code:'Connection code',scan:'Scan this code with Chauffeur. Keep it on this screen.',compare:'Compare this identity with your phone before approving access to workspaces and conversations.',done:'Your phone is paired. You can safely close this window.',error:'Connection unavailable. Check Chauffeur is running and try a new code.',remove:'Revoke',confirm:'Revoke this connection? This phone will need your approval to reconnect.',keep:'Cancel',notRevoked:'This phone could not be revoked. Try again.',failed:'The action failed. Please try again.',local:'Local connection',cloud:'Cloud connection'},fr:{phone:'Téléphone',title:'Connectez votre téléphone',subtitle:'Vos agents à portée de main, où que vous soyez.',pairing:'Associer un appareil',generate:'Générer un QR code',refresh:'Nouveau QR code',approve:'Autoriser ce téléphone',cancel:'Annuler la connexion',step1:'Ouvrir Chauffeur sur le téléphone',step2:'Scanner le QR code',step3:'Autoriser sur cet ordinateur',devices:'Vos appareils',security:'Chiffrement de bout en bout. Autorisez uniquement un téléphone que vous reconnaissez. Les appareils associés se reconnectent automatiquement.',idle:'Prêt',scanning:'En attente du scan',approval:'Vérifier l’identité',paired:'Associé',connected:'Connecté',empty:'Aucun appareil associé pour le moment.',instruction:'Sur votre téléphone, touchez « Connecter un ordinateur », puis « Scanner le QR code ».',getApp:'Pas encore l’app ? Elle est sur chauffeur.askdialog.com/phone.',copy:'Impossible de scanner ? Copier le code',copied:'Copié. Sur votre téléphone, touchez « Saisir le code de connexion » et collez-le.',copyByHand:'Copiez ce code, puis collez-le sur votre téléphone dans « Saisir le code de connexion ».',code:'Code de connexion',scan:'Scannez ce code avec Chauffeur. Gardez-le sur cet écran.',compare:'Comparez cette identité avec celle affichée sur le téléphone avant d’autoriser l’accès aux workspaces et conversations.',done:'Votre téléphone est associé. Vous pouvez fermer cette fenêtre.',error:'Connexion indisponible. Vérifiez que Chauffeur fonctionne, puis générez un nouveau code.',remove:'Révoquer',confirm:'Révoquer cette connexion ? Ce téléphone devra être autorisé à nouveau pour se reconnecter.',keep:'Annuler',notRevoked:'Ce téléphone n’a pas pu être révoqué. Réessayez.',failed:'L’action a échoué. Réessayez.',local:'Connexion locale',cloud:'Connexion cloud'}};const t=k=>words[fr?'fr':'en'][k];document.documentElement.lang=fr?'fr':'en';document.querySelectorAll('[data-i18n]').forEach(e=>e.textContent=t(e.dataset.i18n));
const explanations=${JSON.stringify(explanations)};
function explain(state){
  if(state.refused==='too_much_data'&&state.retryAt){
    const time=new Date(state.retryAt).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});
    return (fr?'Limite de données atteinte. Réessayez à ':'Data limit reached. Try again at ')+time+'.';
  }
  return explanations[state.refused]?.[fr?1:0];
}
const $=id=>document.getElementById(id);let current,shownGeneration;let acting=false;
// Written only when it changes: a screen reader would say it again every second.
function say(id,text){const place=$(id);if(place.textContent!==text)place.textContent=text}
async function post(path){const r=await ask(path,{method:'POST'});if(!r.ok)throw Error('action');}
async function action(name){if(acting||!current)return;acting=true;try{await post('/'+name+'?generation='+current.generation+'&peer='+encodeURIComponent(current.peer));await refresh();}catch{await refresh().catch(()=>{$('status').textContent=t('failed')})}finally{acting=false}}
for(const name of ['approve','revoke'])$(name).onclick=()=>action(name);
async function refresh(){const state=await(await ask('/status')).json();current=state;const connected=state.devices?.some(d=>d.connected);const pending=state.awaitingApproval;const paired=state.authorized||connected;const code=state.hasCode;const error=/could not|cannot|unavailable|session ended|updated daemon/i.test(state.status);$('phase').textContent=t(pending?'approval':code?'scanning':paired?'paired':'idle');$('badge').classList.toggle('active',pending||code||paired);say('status',explain(state)??(error?t('error'):pending?t('compare'):code?t('scan'):paired?t('done'):t('instruction')+(state.devices?.length?'':' '+t('getApp'))));$('approve').hidden=!pending;$('revoke').hidden=!state.peer;$('generate').hidden=pending;$('generate').textContent=t(code?'refresh':'generate');$('peer').hidden=!pending;$('peer').textContent=state.peer||'';if(!code||shownGeneration!==state.generation)forgetCode();shownGeneration=state.generation;if(code&&!$('code').value)void readCode(state.generation).catch(()=>{});$('timer').hidden=!code;const remaining=Math.max(0,Math.ceil((state.expiresAt-Date.now())/1000));$('timer').textContent=code?Math.floor(remaining/60)+':'+String(remaining%60).padStart(2,'0')+' · '+(fr?'Code temporaire':'One-time code'):'';
devices=state.devices??[];showDevices()}
let devices=[],shownDevices;
// The phone to revoke. Its row asks, never confirm(): the app's window shows no such dialog, and answers no.
let revoking;
// held: the key of the button that keeps the keyboard, since the list is drawn again when a phone connects.
function showDevices(held=document.activeElement?.dataset.key){
  const signature=JSON.stringify([devices,revoking]);
  if(signature===shownDevices)return;
  shownDevices=signature;
  const list=$('devices');list.replaceChildren();
  if(!devices.length)list.append(element('p','empty',t('empty')));
  for(const device of devices)list.append(deviceRow(device));
  for(const button of list.querySelectorAll('button'))if(button.dataset.key===held)button.focus();
}
function element(tag,className,text=''){const made=document.createElement(tag);made.className=className;made.textContent=text;return made}
function deviceRow(device){
  const step=revoking?.id===device.id?revoking.step:undefined;const end=device.peer_id.slice(-8);
  const name=['Android phone','Phone'].includes(device.name)?t('phone'):device.name;
  const row=element('div','device');const main=element('div','device-main');const title=element('div','device-name',name);
  title.append(element('span','badge'+(device.connected?' active':''),t(device.connected?'connected':'paired')));
  main.append(title,element('div','device-meta',end+' · '+t(device.relay.startsWith('ws:')?'local':'cloud')));
  row.append(element('span','device-icon','▯'),main);
  const turn=(next,held)=>{revoking=next&&{id:device.id,step:next};showDevices(held&&held+device.id)};
  const button=(className,word,onclick)=>{
    const made=element('button',className,t(word));made.dataset.key=word+device.id;made.disabled=revoking?.step==='sent';made.onclick=onclick;
    if(word==='remove')made.setAttribute('aria-label',t(word)+' '+name+' '+end);
    if(step)made.setAttribute('aria-describedby','asked');
    row.append(made);
  };
  if(!step){button('remove','remove',()=>turn('asked','keep'));return row}
  const asked=element('div','device-asked',t(step==='failed'?'notRevoked':'confirm'));asked.id='asked';main.append(asked);
  button('danger','remove',async()=>{
    turn('sent');
    try{await post('/forget?device='+encodeURIComponent(device.id))}catch{return turn('failed','keep')}
    devices=devices.filter(other=>other.id!==device.id);turn();
  });
  button('remove','keep',()=>turn(undefined,'remove'));
  return row;
}
// The code's image, and what it says for a phone that cannot scan it. Read before the click: a webview copies during it only.
async function readCode(generation){const [text,image]=await Promise.all(['/code','/qr'].map(async path=>{const answer=await ask(path+'?generation='+generation);return answer.ok?answer.text():''}));if(text&&image&&current?.hasCode&&current.generation===generation){$('code').value=text;$('copy').hidden=false;showQr(image)}}
function showQr(image){const qr=$('qr');if(image)qr.setAttribute('src','data:image/svg+xml,'+encodeURIComponent(image));else qr.removeAttribute('src');qr.hidden=!image;$('placeholder').toggleAttribute('hidden',!!image)}
// The state goes too, so that an answer on its way brings nothing back.
function loseCode(){current=undefined;forgetCode()}
function forgetCode(){showQr('');$('code').value='';$('copied').textContent='';$('code').hidden=$('copy').hidden=true}
$('code').setAttribute('aria-label',t('code'));
// Copied or not, the code stays in sight, selected.
$('copy').onclick=()=>{if(!current||Date.now()>=current.expiresAt)return loseCode();const field=$('code');field.hidden=false;field.focus();field.select();$('copied').textContent=t(document.execCommand('copy')?'copied':'copyByHand')};
$('generate').onclick=async()=>{if(acting)return;acting=true;$('generate').disabled=true;loseCode();try{await post('/new');await refresh()}catch{await refresh().catch(()=>{$('status').textContent=t('failed')})}finally{acting=false;$('generate').disabled=false}};
const tick=()=>refresh().catch(()=>{loseCode();say('status',t('error'))});tick();setInterval(tick,1000);
`;
