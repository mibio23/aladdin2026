import React, { useRef, useState, useCallback, useEffect } from 'react';
import { Camera } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/use-toast';
import { logger } from '@/utils/silentLogger';
import { useSafeI18nWithRouter } from '@/lib/i18n/i18nContextWithRouter';

interface CameraCaptureProps {
  onImageCapture: (blob: Blob) => void;
  isActive: boolean;
  onToggle: () => void;
}

const CameraCapture: React.FC<CameraCaptureProps> = ({
  onImageCapture,
  isActive,
  onToggle
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [cameraStream, setCameraStream] = useState<MediaStream | null>(null);
  const { toast } = useToast();
  const { t } = useSafeI18nWithRouter();

  const startCamera = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ 
        video: { 
          width: { ideal: 640 },
          height: { ideal: 480 },
          facingMode: 'environment'
        } 
      });
      
      setCameraStream(stream);
      
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        videoRef.current.play();
      }
    } catch (error) {
      logger.error('Erreur accès caméra:', error);
      toast({
        title: t('search.errors.cameraErrorTitle'),
        description: t('search.errors.cameraError'),
        variant: "destructive",
      });
    }
  }, [t, toast]);

  const stopCamera = useCallback(() => {
    if (cameraStream) {
      cameraStream.getTracks().forEach(track => track.stop());
      setCameraStream(null);
    }
  }, [cameraStream]);

  const capturePhoto = () => {
    if (!videoRef.current || !canvasRef.current) return;

    const canvas = canvasRef.current;
    const video = videoRef.current;
    const context = canvas.getContext('2d');

    if (!context) return;

    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    context.drawImage(video, 0, 0);

    canvas.toBlob((blob) => {
      if (blob) {
        onImageCapture(blob);
        stopCamera();
        onToggle();
      }
    }, 'image/jpeg', 0.8);
  };

  useEffect(() => {
    if (isActive) {
      startCamera();
    } else {
      stopCamera();
    }

    return () => stopCamera();
  }, [isActive, startCamera, stopCamera]);

  if (!isActive) {
    return null;
  }

  return (
    <div className="space-y-4">
      <div className="relative rounded-lg overflow-hidden bg-black">
        <video
          ref={videoRef}
          className="w-full h-64 object-cover"
          autoPlay
          muted
          playsInline
        />
        <canvas ref={canvasRef} className="hidden" />
      </div>
      <div className="flex gap-2 justify-center">
        <Button onClick={capturePhoto} className="bg-primary">
          <Camera className="w-4 h-4 mr-2" />
          Capturer
        </Button>
        <Button onClick={onToggle} variant="outline">
          Annuler
        </Button>
      </div>
    </div>
  );
};

export default CameraCapture;
