### Clone the Repo

### Version 1

### Prerequisites

Before running the project, make sure you have:

1. **Ollama setup**
   - Install Ollama and download any local model.
   - Example model used during development:
     ```
     gemma3:1b
     ```
   - Cloud models can also be used.
   - Configure the Api keys (I used Groq and Gemini)

2. **Cloudflared setup**
   - Download `cloudflared.exe`.
   - Place it in the same folder as this repository.

---

### Running the Project

Open **three separate command prompts** in the project directory.

### T 1 : Start Server

```bash
node server.js
```

### T 2 : Start Cloudflare Tunnel

```bash
cloudflared tunnel --protocol http2 --url http://localhost:3000
```

### T 3 : Start Ollama Model

```bash
ollama run gemma3:1b
```

---

If the project does not start correctly, try creating an empty file:

```
localai_data.json
```

in the project directory.

---

I will keep up with further updates. (26/08/26)

---

Update (12/12/26)

Updated and patched a major security lapse :
server logic was exposed in production. fixed by wanted-presentation.
Server hijacking risk mitigated. server authentication strengthened. 


