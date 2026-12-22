import http from 'http';
import { spawn } from 'child_process';

const PORT = process.env.PORT || 3000;

http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Aethero vivo');
}).listen(PORT, () => {
  console.log(`Puerto ${PORT} activo`);
});

spawn('npm', ['start'], { stdio: 'inherit', shell: true });
