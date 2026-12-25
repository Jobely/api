# Sauvegarde et restauration de la base (voir README, « Sauvegardes »). Même version majeure que le serveur PostgreSQL.
FROM postgres:18
RUN apt-get update && apt-get install -y --no-install-recommends age curl ca-certificates openssl && rm -rf /var/lib/apt/lists/*
COPY --chmod=755 backup/*.sh /backup/
COPY --chmod=644 backup/*.sql /backup/
ENV PATH="/backup:${PATH}"
USER postgres
ENTRYPOINT []
CMD ["backup.sh"]
