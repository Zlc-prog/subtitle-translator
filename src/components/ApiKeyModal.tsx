import React, { useState, useEffect } from "react";
import { useSubtitleStore } from "../stores/subtitleStore";
import { saveApiKey, saveModel } from "../services/configService";
import { ModelType } from "../types/subtitle";

interface ApiKeyModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const MODEL_OPTIONS: { value: ModelType; label: string; desc: string }[] = [
  { value: "deepseek-v4-flash", label: "DeepSeek V4 Flash", desc: "速度快、成本低，适合简单任务" },
  { value: "deepseek-v4-pro", label: "DeepSeek V4 Pro", desc: "质量高、更精准，适合翻译和创意写作" },
];

export default function ApiKeyModal({ isOpen, onClose }: ApiKeyModalProps) {
  const { apiKey, setApiKey, model, setModel } = useSubtitleStore();
  const [key, setKey] = useState(apiKey);
  const [selectedModel, setSelectedModel] = useState<ModelType>(model);

  useEffect(() => {
    setKey(apiKey);
    setSelectedModel(model);
  }, [apiKey, model, isOpen]);

  if (!isOpen) return null;

  const handleSave = async () => {
    setApiKey(key.trim());
    setModel(selectedModel);
    await saveApiKey(key.trim());
    await saveModel(selectedModel);
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div className="bg-white rounded-xl shadow-2xl w-[480px]">
        <div className="px-5 py-4 border-b border-gray-200 flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-800">DeepSeek API 设置</h2>
          <button
            onClick={onClose}
            className="text-gray-400 hover:text-gray-600 text-lg leading-none"
          >
            ✕
          </button>
        </div>

        <div className="px-5 py-4 space-y-4">
          {/* Model selection */}
          <div>
            <div className="text-xs font-medium text-gray-500 mb-2">默认模型</div>
            <div className="space-y-2">
              {MODEL_OPTIONS.map((opt) => (
                <label
                  key={opt.value}
                  className={`flex items-start gap-3 px-3 py-2.5 rounded-lg cursor-pointer border transition-colors ${
                    selectedModel === opt.value
                      ? "border-blue-300 bg-blue-50"
                      : "border-gray-200 hover:bg-gray-50"
                  }`}
                >
                  <input
                    type="radio"
                    name="modelSelect"
                    checked={selectedModel === opt.value}
                    onChange={() => setSelectedModel(opt.value)}
                    className="mt-0.5 w-3.5 h-3.5 text-blue-600 accent-blue-600"
                  />
                  <div>
                    <div className="text-sm font-medium text-gray-800">{opt.label}</div>
                    <div className="text-xs text-gray-400 mt-0.5">{opt.desc}</div>
                  </div>
                </label>
              ))}
            </div>
          </div>

          {/* API Key */}
          <div>
            <div className="text-xs font-medium text-gray-500 mb-2">API Key</div>
            <p className="text-xs text-gray-400 mb-2">
              API Key 将安全存储在本地，不会上传到任何服务器。
            </p>
            <input
              type="password"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              placeholder="sk-..."
              className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              autoFocus
              onKeyDown={(e) => e.key === "Enter" && handleSave()}
            />
          </div>
        </div>

        <div className="px-5 py-3 border-t border-gray-200 flex justify-end gap-2">
          <button
            onClick={onClose}
            className="px-4 py-1.5 text-sm text-gray-600 hover:bg-gray-100 rounded-lg"
          >
            取消
          </button>
          <button
            onClick={handleSave}
            className="px-4 py-1.5 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700"
          >
            保存
          </button>
        </div>
      </div>
    </div>
  );
}
