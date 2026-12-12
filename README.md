# Planilume

Ferramenta web para importar CSV, verificar qualidade, aplicar transformações, explorar os dados e exportar o resultado.

## Estrutura

- `dist/`: landing page e aplicação estática publicada no Netlify.
- `cloudflare/worker.js`: API de autenticação, catálogo e persistência privada.
- `cloudflare/migrations/`: esquema D1 versionado.
- `cloudflare/wrangler.toml`: bindings de D1 e R2, sem segredos.

## Dados e privacidade

O CSV é lido e processado no navegador. O app continua salvando automaticamente uma cópia local no IndexedDB. Uma cópia só é enviada à Cloudflare quando a pessoa entra na conta e escolhe **Salvar na nuvem**. O conteúdo compactado fica em um bucket R2 privado; contas, sessões e metadados ficam no D1 `planilume-prod`. Cada conta pode guardar até cinco bases, de até 25 MB compactados cada.

O catálogo de exemplos continua no banco `planilume-demo`, consultado pelo Worker sem alteração. O repositório não contém senhas, tokens de sessão ou chaves Cloudflare.

## Contas

As senhas são derivadas com PBKDF2-HMAC-SHA-256 e salt aleatório. As sessões são assinadas, expiram em sete dias e podem ser revogadas no logout. O acesso aos objetos R2 é sempre intermediado pela API e validado contra a conta proprietária. O formulário exige senha de pelo menos 12 caracteres; a pessoa pode trocar a senha ou excluir a conta e os arquivos após confirmar a senha. Esta versão ainda não envia e-mail de verificação nem oferece recuperação automática de senha; a própria tela informa essa limitação.

## Operação

O Netlify publica `dist/`. O Worker `planilume-cloud-api` usa:

- D1 `planilume-prod` (contas, sessões, limite de uso e metadados);
- D1 `planilume-demo` (catálogo de exemplos, somente leitura na API);
- R2 `planilume-private` (objetos compactados e privados).

O segredo `SESSION_SECRET` deve existir apenas como secret do Worker Cloudflare. Nunca grave esse valor no repositório nem em configuração pública. As origens CORS e o CSP são restritos ao site `https://planilume.netlify.app`.

## Verificações locais

Com Node.js 24 ou superior, execute `npm run check` para verificar a sintaxe e `npm run test:worker` para validar autenticação, persistência compactada, isolamento entre contas, alteração de senha e exclusão de dados usando SQLite e R2 simulados em memória.

## Limites atuais

- Arquivo CSV de entrada: 10 MB e até 50.000 linhas / 100 campos.
- Persistência na nuvem: até cinco espaços por conta, 25 MB compactados por espaço e 75 MB no total por conta.
- O processamento analítico continua local; o backend fornece autenticação e continuidade entre dispositivos, sem expor o CSV a terceiros.
