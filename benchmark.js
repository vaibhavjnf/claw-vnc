const http = require('http');

const SIZE = 40 * 1024 * 1024; // 40MB
const data = Buffer.alloc(SIZE, 'a');

function uploadFile(id) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const req = http.request({
      hostname: '127.0.0.1',
      port: 8080,
      path: `/api/files/upload?path=/tmp/test_upload_${id}.txt`,
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': SIZE
      }
    }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => resolve({ id, time: Date.now() - start, status: res.statusCode }));
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function checkHealth() {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const req = http.request({
      hostname: '127.0.0.1',
      port: 8080,
      path: '/health',
      method: 'GET'
    }, (res) => {
      res.on('data', () => {});
      res.on('end', () => resolve({ time: Date.now() - start, status: res.statusCode }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function run() {
  console.log('Starting baseline benchmark...');
  const start = Date.now();

  const uploads = [];
  for (let i = 0; i < 5; i++) {
    uploads.push(uploadFile(i));
  }

  // Try to hit health endpoint while uploads are happening
  setTimeout(async () => {
    try {
      const healthResult = await checkHealth();
      console.log(`Health check took ${healthResult.time}ms`);
    } catch (e) {
      console.log(`Health check failed: ${e.message}`);
    }
  }, 50);

  const results = await Promise.all(uploads);
  console.log(`Total benchmark time: ${Date.now() - start}ms`);
  console.log(results);
}

run().catch(console.error);
