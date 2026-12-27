#!/usr/bin/env node
// rt-client.js — PC 端远程终端客户端(server/Mac 互远程用手机方案同款服务端)
// 用法:
//   node rt-client.js <host> [options]
// 选项:
//   -p, --port <n>       端口(默认 7681)
//   -t, --token <s>      token(默认读 RT_TOKEN 环境变量)
//   -a, --app <name>     服务端 app 名:kimi|claude|tmux|shell(默认 shell)
//   -s, --session <name> tmux 会话名(默认 phone);任意 app 都可带 -s,
//                        服务端会把应用包进同名 tmux 会话:断线/服务端重启后
//                        远端进程不死,重连接回同一会话(推荐用法)。
//                        注意:同一会话名多处打开是同屏镜像(设计如此)。
// 例:
//   RT_TOKEN=CHANGE_ME_TOKEN node rt-client.js 100.64.1.2                 # 远端 shell(裸 PTY,断线即死)
//   RT_TOKEN=CHANGE_ME_TOKEN node rt-client.js 100.64.1.2 -a shell -s work # shell 包进 tmux,断线重连接回
// 退出:远端进程退出自动断;本地 Ctrl+\ 强制退出客户端。
// 断线:网络抖动/服务端重启导致掉线时,指数退避自动重连(1s→2s→…→30s 封顶);
//      首次连接就失败(配置错/对端不在线)则直接退出,不盲目重试。
const { WebSocket } = require('ws');

function parseArgs(argv) {
  const args = { port: 7681, app: 'shell', session: 'phone', token: process.env.RT_TOKEN || '' };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-p' || a === '--port') args.port = +argv[++i];
    else if (a === '-t' || a === '--token') args.token = argv[++i];
    else if (a === '-a' || a === '--app') args.app = argv[++i];
    else if (a === '-s' || a === '--session') { args.session = argv[++i]; args.sessionGiven = true; }
    else if (a === '-h' || a === '--help') { console.log('用法: node rt-client.js <host> [-p port] [-t token] [-a app] [-s session]'); process.exit(0); }
    else pos.push(a);
  }
  args.host = pos[0];
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (!args.host) { console.error('缺 host。-h 看用法'); process.exit(1); }
if (!args.token) { console.error('缺 token:-t 或 RT_TOKEN 环境变量'); process.exit(1); }

const qs = new URLSearchParams({
  app: args.app, token: args.token,
  cols: String(process.stdout.columns || 80),
  rows: String(process.stdout.rows || 24),
});
// 显式给了 -s 就带上(任意 app)——服务端语义 tmux new-session -A -s <名> <命令>
if (args.sessionGiven) qs.set('session', args.session);
const url = `ws://${args.host}:${args.port}/ws?${qs}`;

let ws = null;
let everConnected = false; // 从未连上过 = 配置/网络错误,直接退出;连上过才自动重连
let quitting = false;      // 主动退出(远端 exit/服务端错误/Ctrl+\),不重连
let retryDelay = 1000;
let retryTimer = null;

// 任何退出路径都恢复终端 raw mode
process.on('exit', () => { if (process.stdin.isTTY) process.stdin.setRawMode(false); });

function cleanup(code) {
  quitting = true;
  clearTimeout(retryTimer);
  process.stdout.write('\r\n[rt-client 断开]\r\n');
  process.exit(code);
}

function scheduleReconnect() {
  process.stdout.write(`\r\n[rt-client 掉线] ${retryDelay / 1000}s 后重连…(Ctrl+\\ 退出)\r\n`);
  retryTimer = setTimeout(() => {
    retryDelay = Math.min(retryDelay * 2, 30000);
    connect();
  }, retryDelay);
}

function connect() {
  ws = new WebSocket(url, { perMessageDeflate: false });

  ws.on('open', () => {
    process.stdout.write(everConnected
      ? '\r\n[rt-client 已重连]\r\n'
      : `[rt-client 已连接 ${args.host} app=${args.app}]\r\n`);
    everConnected = true;
    retryDelay = 1000;
    // 重连后 PTY/tmux 是新建的,同步一次当前窗口尺寸
    ws.send(JSON.stringify({ type: 'resize', cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 }));
  });

  ws.on('message', (data, isBinary) => {
    if (isBinary) { process.stdout.write(data); return; }
    try {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'exit') cleanup(msg.code || 0);
      else if (msg.type === 'error') { console.error('\r\n[服务端错误]', msg.message); cleanup(1); }
    } catch { /* 非 JSON 文本帧忽略 */ }
  });

  ws.on('close', () => { if (!quitting) scheduleReconnect(); });

  ws.on('error', e => {
    // 首次连接失败:保持旧行为,报错退出;
    // 连上过之后的传输错误由随后的 close 事件走重连,这里不重复处理
    if (!everConnected) { console.error('[连接失败]', e.message); process.exit(1); }
  });
}

if (process.stdin.isTTY) {
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('data', d => {
    // Ctrl+\ (0x1c) 本地强退
    if (d.length === 1 && d[0] === 0x1c) { if (ws && ws.readyState === WebSocket.OPEN) ws.close(); cleanup(0); }
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(d);
  });
  process.stdout.on('resize', () => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'resize', cols: process.stdout.columns, rows: process.stdout.rows }));
    }
  });
}
process.on('SIGINT', () => { if (ws && ws.readyState === WebSocket.OPEN) ws.send(Buffer.from([3])); });

connect();
