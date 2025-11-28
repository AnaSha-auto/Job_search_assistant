# Playwright-ready image (Node 22 + Chrome + Xvfb)
FROM apify/actor-node-playwright-chrome:22

ENV NODE_ENV=production

# Працюємо в домашній теці некореневого користувача — тут є права на запис
USER root
WORKDIR /home/myuser/app

# 1) Маніфести для кешу шарів
COPY package*.json ./
RUN chown -R myuser:myuser /home/myuser

# 2) Інсталь залежностей від імені myuser
USER myuser
RUN if [ -f package-lock.json ] || [ -f npm-shrinkwrap.json ]; then \
      npm ci --omit=dev; \
    else \
      npm install --omit=dev; \
    fi && npm cache clean --force

# 3) Копіюємо решту коду
USER root
COPY . ./
RUN chown -R myuser:myuser /home/myuser/app
USER myuser

# 4) Маленький хелсчек: покажемо, що ми дійсно бачимо файли (можна прибрати після дебагу)
# RUN ls -la && (ls -la src || true)

# 5) Запуск напряму: якщо немає main.js — спробуємо src/main.js
CMD ["npm", "start", "--silent"]