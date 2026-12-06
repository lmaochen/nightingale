import { Canvas } from '@react-three/fiber';

import type { MicReactiveRef } from '@/features/microphone/hooks/use-mic-reactive';
import { useReactiveShaderUniforms } from '@/features/playback/hooks/use-reactive-shader-uniforms';

import { shaders, vertexShader } from './shaders';

type ShaderVisualizerProps = {
  shaderIndex: number;
  isPlaying: boolean;
  customFragment?: string;
  reactiveRef?: MicReactiveRef;
  performanceMode?: boolean;
  className?: string;
  onReady?: () => void;
};

const ShaderQuad = ({
  shaderIndex,
  isPlaying,
  customFragment,
  reactiveRef,
  performanceMode,
}: ShaderVisualizerProps) => {
  const fragmentShader = customFragment ?? shaders[shaderIndex].fragmentShader;
  const uniforms = useReactiveShaderUniforms(
    reactiveRef,
    isPlaying,
    performanceMode === true ? 12 : 60,
  );

  return (
    <mesh>
      <planeGeometry args={[2, 2]} />
      <shaderMaterial
        key={typeof customFragment === 'string' && customFragment !== '' ? 'custom' : shaderIndex}
        vertexShader={vertexShader}
        fragmentShader={fragmentShader}
        uniforms={uniforms}
      />
    </mesh>
  );
};

export const ShaderVisualizer = ({
  className = 'fixed inset-0',
  onReady,
  ...props
}: ShaderVisualizerProps) => (
  <div className={className}>
    <Canvas
      flat
      dpr={props.performanceMode === true ? 0.6 : 1}
      gl={{
        antialias: props.performanceMode !== true,
        powerPreference: props.performanceMode === true ? 'low-power' : 'high-performance',
      }}
      onCreated={() => requestAnimationFrame(() => onReady?.())}
    >
      <ShaderQuad {...props} />
    </Canvas>
  </div>
);
