# Gundil NVR person detector (docker compose service "detector").
# GPU=0 (default): ONNX Runtime on the CPU.
# GPU=1: ONNX Runtime with CUDA for NVIDIA GPUs (CUDA and cuDNN come as pip
#        packages, about 2 GB more); the host needs the NVIDIA driver and the
#        NVIDIA Container Toolkit (see docker-compose.gpu.yml).
FROM python:3.12-slim
ARG GPU=0
WORKDIR /app
COPY requirements.txt fetch_model.py ./
RUN pip install --no-cache-dir -r requirements.txt \
 && if [ "$GPU" = 1 ]; then pip install --no-cache-dir "onnxruntime-gpu[cuda,cudnn]==1.32.0"; \
    else pip install --no-cache-dir onnxruntime==1.32.0; fi \
 && python fetch_model.py /app/model \
 && useradd --system --create-home detector
COPY detector.py ./
USER detector
ENV PYTHONUNBUFFERED=1 MODEL_PATH=/app/model/yolox_nano.onnx
CMD ["python", "detector.py"]
